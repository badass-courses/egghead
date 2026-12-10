# Shared pure boundary helpers. No Rails, database, network or provider calls.
require 'json'
require 'openssl'
require 'digest'
require 'base64'
require 'zlib'
require 'stringio'
require 'time'

module ErasureCbSupport
  TRANSPORT_PURPOSE = 'egghead-erasure-rails-transport-v1'.freeze
  TASK_INPUT_PURPOSE = 'rails-task-input-v1'.freeze

  def self.normalize_email(email)
    email.to_s.strip.downcase
  end

  def self.hash_email(email, key)
    normalized = normalize_email(email)
    raise 'empty_identity' if normalized.empty?
    OpenSSL::HMAC.hexdigest('SHA256', key, normalized)
  end

  def self.suppression_key(env = ENV)
    primary = env['ERASURE_SUPPRESSION_HMAC_KEY']
    legacy = env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY']
    raise 'suppression_key_conflict' if primary && legacy && primary != legacy
    key = primary || legacy
    raise 'suppression_key_missing' if key.nil? || key.empty?
    key
  end

  def self.recipient_key(pem)
    raise 'recipient_missing' unless pem&.start_with?('-----BEGIN PUBLIC KEY-----')
    key = OpenSSL::PKey.read(pem)
    raise 'recipient_rsa_3072_required' unless key.is_a?(OpenSSL::PKey::RSA) && !key.private? && key.n.num_bits == 3072
    key
  end

  def self.recipient_sha(key)
    Digest::SHA256.hexdigest(key.public_to_der)
  end

  def self.seal(payload, key)
    cipher = OpenSSL::Cipher.new('aes-256-gcm')
    cipher.encrypt
    cipher.key = OpenSSL::KDF.hkdf(key, salt: 'egghead-erasure-cb-v1', info: 'rails-evidence-v2', length: 32, hash: 'SHA256')
    iv = OpenSSL::Random.random_bytes(12)
    cipher.iv = iv
    cipher.auth_data = ''
    encrypted = cipher.update(JSON.generate(payload)) + cipher.final
    JSON.generate({ iv: iv.unpack1('H*'), tag: cipher.auth_tag.unpack1('H*'), ciphertext: encrypted.unpack1('H*') })
  end

  # The plaintext here is the existing symmetric Rails envelope, not naked facts.
  def self.transport(sealed, recipient)
    fingerprint = recipient_sha(recipient)
    plaintext_sha = Digest::SHA256.hexdigest(sealed)
    content_key = OpenSSL::Random.random_bytes(32)
    iv = OpenSSL::Random.random_bytes(12)
    cipher = OpenSSL::Cipher.new('aes-256-gcm')
    cipher.encrypt
    cipher.key = content_key
    cipher.iv = iv
    cipher.auth_data = [TRANSPORT_PURPOSE, fingerprint, plaintext_sha].join("\0")
    ciphertext = cipher.update(sealed) + cipher.final
    wrapped = recipient.encrypt(content_key, 'rsa_padding_mode' => 'oaep', 'rsa_oaep_md' => 'sha256', 'rsa_mgf1_md' => 'sha256')
    Base64.strict_encode64(JSON.generate({ version: 1, algorithm: 'RSA-3072-OAEP-SHA256+AES-256-GCM', recipientSha256: fingerprint, plaintextSha256: plaintext_sha, wrappedKey: Base64.strict_encode64(wrapped), iv: iv.unpack1('H*'), tag: cipher.auth_tag.unpack1('H*'), ciphertext: Base64.strict_encode64(ciphertext) }))
  end

  def self.exact_keys(value, keys, error)
    raise error unless value.is_a?(Hash) && value.keys.sort == keys.sort
  end

  # Identical to Node's canonicalAuthorityBytes for the ASCII authority schema:
  # recursively sorted keys, two-space indentation, preserved array order,
  # standard JSON escaping/separators, empty []/{}, and one trailing LF.
  def self.canonical_authority_value(value, depth = 0)
    indent = '  ' * depth
    child_indent = '  ' * (depth + 1)
    if value.is_a?(Hash)
      return '{}' if value.empty?
      parts = value.keys.sort.map { |key| child_indent + JSON.generate(key) + ': ' + canonical_authority_value(value.fetch(key), depth + 1) }
      "{\n#{parts.join(",\n")}\n#{indent}}"
    elsif value.is_a?(Array)
      return '[]' if value.empty?
      parts = value.map { |item| child_indent + canonical_authority_value(item, depth + 1) }
      "[\n#{parts.join(",\n")}\n#{indent}]"
    else
      JSON.generate(value)
    end
  end

  def self.canonical_authority_bytes(value)
    canonical_authority_value(value) + "\n"
  end

  # Parse original bytes here: accepting an already parsed object would lose
  # duplicate members before the canonical-byte check can see them.
  def self.completed_authority(authority_bytes, candidate_bytes)
    authority = JSON.parse(authority_bytes)
    raise 'AUTHORITY_V1_START_ONLY_REFUSED' if authority.fetch('version') == 1
    exact_keys(authority, %w[version approval receipt records], 'date_authority_keys')
    raise 'date_authority_version' unless authority.fetch('version').is_a?(Integer) && authority.fetch('version') == 2
    receipt = authority.fetch('receipt')
    exact_keys(receipt, %w[version policy dataset apiHost apl countApl startTime endTime querySha256 candidateSha256 rowCount no_email matchedEvents authorityRecords held], 'date_authority_receipt_keys')
    raise 'date_authority_policy' unless receipt.fetch('version').is_a?(Integer) && receipt.fetch('version') == 2 && receipt.fetch('policy') == 'completed-deletion-start-v2'
    start_time = '2026-02-04T00:00:00.000Z'
    end_time = receipt.fetch('endTime')
    raise 'date_authority_range' unless receipt.fetch('startTime') == start_time && Time.iso8601(end_time).utc.iso8601(3) == end_time && end_time > start_time && Time.iso8601(end_time) <= Time.now
    filter = "['egghead-rails']\n| where _time >= datetime(#{start_time}) and _time < datetime(#{end_time})\n| where ['unknown.event'] in (\"user.deletion_started\", \"user.deletion_completed\")"
    apl = "#{filter}\n| project _time, event_time = ['unknown.timestamp'], email = ['unknown.email'], event = ['unknown.event'], user_id = ['unknown.user_id']\n| order by _time asc"
    count_apl = "#{filter}\n| summarize row_count = count()"
    descriptor = { dataset: 'egghead-rails', apiHost: 'api.axiom.co', apl: apl, countApl: count_apl, startTime: start_time, endTime: end_time }
    raise 'date_authority_query' unless descriptor.all? { |name, value| receipt.fetch(name.to_s) == value }
    query_sha = Digest::SHA256.hexdigest(JSON.generate(descriptor))
    raise 'date_authority_query_sha' unless receipt.fetch('querySha256') == query_sha && authority.fetch('approval') == "axiom-query:#{query_sha}"
    raise 'date_authority_candidate' unless receipt.fetch('candidateSha256') == Digest::SHA256.hexdigest(candidate_bytes)
    candidates = JSON.parse(candidate_bytes)
    raise 'candidate_version' unless candidates.fetch('version') == 2
    targets = candidates.fetch('hmacs')
    raise 'candidate_hash' unless targets.uniq == targets && targets.all? { |h| h.match?(/\A[a-f0-9]{64}\z/) }
    events = authority.fetch('records')
    counters = %w[rowCount no_email matchedEvents authorityRecords].map { |name| receipt.fetch(name) }
    held = receipt.fetch('held')
    reasons = %w[noCompletedDeletion uncompletedLatestStart conflictingUserIds ambiguousStarts missingUserId]
    raise 'date_authority_counts' unless held.keys.sort == reasons.sort && (counters + held.values).all? { |value| value.is_a?(Integer) && value >= 0 && value <= 9007199254740991 }
    raise 'date_authority_coverage' unless receipt.fetch('authorityRecords') == events.length && receipt.fetch('matchedEvents') <= receipt.fetch('rowCount') && events.length <= receipt.fetch('matchedEvents') && held.values.sum + events.length == targets.length
    raise 'date_authority_duplicates' unless events.map { |row| row.fetch('hmac') }.uniq.length == events.length
    events.each do |row|
      exact_keys(row, %w[hmac erasedAt completedAt source], 'date_authority_record_keys')
      raise 'date_authority_source' unless row.fetch('source') == 'axiom-completed-deletion-start' && targets.include?(row.fetch('hmac'))
      erased = row.fetch('erasedAt')
      completed = row.fetch('completedAt')
      raise 'date_authority_time' unless [erased, completed].all? { |value| Time.iso8601(value).utc.iso8601(3) == value } && erased >= start_time && completed > erased && completed < end_time
    end
    raise 'AUTHORITY_NONCANONICAL' unless authority_bytes.b == canonical_authority_bytes(authority).b
    events
  end

  # Restore exact original bytes and verify pins before any model is read.
  # The bundle contains ciphertext input, never readable customer handoff data.
  def self.task_input(encoded, key, recipient)
    bytes = Base64.strict_decode64(encoded)
    raise 'task_input_short' if bytes.bytesize < 29
    cipher = OpenSSL::Cipher.new('aes-256-gcm')
    cipher.decrypt
    cipher.key = OpenSSL::KDF.hkdf(key, salt: 'egghead-erasure-cb-v1', info: TASK_INPUT_PURPOSE, length: 32, hash: 'SHA256')
    cipher.iv = bytes.byteslice(0, 12)
    cipher.auth_tag = bytes.byteslice(12, 16)
    cipher.auth_data = TASK_INPUT_PURPOSE
    decoded = Zlib::GzipReader.new(StringIO.new(cipher.update(bytes.byteslice(28..)) + cipher.final)).read
    data = JSON.parse(decoded)
    raise 'task_input_version' unless data.fetch('version') == 1
    raise 'task_input_recipient' unless data.fetch('recipientSha256') == recipient_sha(recipient)
    candidate = data.fetch('candidateBytes')
    authority = data.fetch('authorityBytes')
    raise 'task_input_bytes' unless candidate.is_a?(String) && authority.is_a?(String)
    raise 'task_candidate_sha' unless Digest::SHA256.hexdigest(candidate) == data.fetch('candidateSha256')
    raise 'task_authority_sha' unless Digest::SHA256.hexdigest(authority) == data.fetch('authoritySha256')
    completed_authority(authority, candidate)
    { candidate: candidate, authority: authority, authority_sha: data.fetch('authoritySha256') }
  end
end
