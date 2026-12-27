# Shared pure boundary helpers. No Rails, database, network or provider calls.
require 'json'
require 'openssl'
require 'digest'
require 'base64'
require 'zlib'
require 'stringio'
require 'time'
require 'date'

module ErasureCbSupport
  TRANSPORT_PURPOSE = 'egghead-erasure-rails-transport-v1'.freeze
  TASK_INPUT_PURPOSE = 'rails-task-input-v1'.freeze
  # Match Node: allow only small producer/validator clock differences.
  CUSTODY_EVIDENCE_CLOCK_SKEW_MS = 60_000

  # Diagnostic-only state: input -> boot -> read -> encode -> transport.
  # Never copy exception messages, arbitrary class names or subject values.
  class TaskProgress
    STAGES = %w[input boot read encode transport].freeze
    FAMILIES = %w[setup authority transaction users optouts contacts bound_users subscriptions accounts account_subscriptions purchases gifts bindings activity facts].freeze
    EXCEPTIONS = %w[StandardError RuntimeError ArgumentError TypeError KeyError NoMethodError NameError RangeError IOError EOFError SystemExit Timeout::Error JSON::ParserError JSON::GeneratorError Encoding::CompatibilityError Encoding::InvalidByteSequenceError Encoding::UndefinedConversionError ActiveRecord::StatementInvalid ActiveRecord::RecordNotFound ActiveRecord::QueryCanceled ActiveRecord::ConnectionTimeoutError ActiveRecord::ConnectionNotEstablished PG::Error PG::QueryCanceled PG::ConnectionBad PG::InvalidTextRepresentation PG::CharacterNotInRepertoire Errno::EPIPE].freeze

    def initialize
      @started_ms = Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)
      @stage = 'input'
      @family = 'other'
    end

    def stage=(value)
      @stage = value if STAGES.include?(value)
    end

    def family=(value)
      @family = FAMILIES.include?(value) ? value : 'other'
    end

    def failure(error)
      event = { event: 'rails_task_failed', code: 'RAILS_TASK_BOOTSTRAP_INVALID',
        stage: @stage, elapsed_ms: Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond) - @started_ms }
      event[:fact_family] = @stage == 'read' ? @family : 'none'
      name = error.class.name
      event[:exception_class] = EXCEPTIONS.include?(name) ? name : 'other'
      event
    end
  end

  def self.task_stage(value)
    ERASURE_CB_TASK_PROGRESS.stage = value if defined?(ERASURE_CB_TASK_PROGRESS)
  end

  def self.fact_family(value)
    ERASURE_CB_TASK_PROGRESS.family = value if defined?(ERASURE_CB_TASK_PROGRESS)
  end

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

  # Framing only: never alter the sealed bytes or the recipient envelope.
  # Leave headroom for JSON metadata; enforce the original cap including LF.
  def self.write_transport(output, transported)
    count = (transported.bytesize + 148_999) / 149_000
    header = { event: 'rails_evidence_transport', version: 1, count: count,
      bytes: transported.bytesize, sha256: Digest::SHA256.hexdigest(transported) }
    write_line = lambda do |record|
      line = JSON.generate(record) + "\n"
      raise 'evidence_transport_line_budget_exceeded' if line.bytesize > 150_000
      raise IOError, 'evidence_transport_short_write' unless output.write(line) == line.bytesize
    end
    write_line.call(header)
    count.times do |index|
      write_line.call({ event: 'rails_evidence_chunk', version: 1, index: index, count: count,
        data: transported.byteslice(index * 149_000, 149_000) })
    end
    output.flush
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

  AUTHORITY_ROW_LIMIT = 50_000

  # Same keyed name as Node's railsAccountHmac. The authority file has no Rails ids.
  def self.rails_account_hmac(id, key)
    OpenSSL::HMAC.hexdigest('SHA256', key, "rails-user:#{id}")
  end

  # Unlike Time.iso8601, full DateTime parsing does not consult Time.now for a default zone year.
  def self.authority_time(value)
    DateTime.iso8601(value).to_time.utc
  end

  # Parse original bytes here: accepting an already parsed object would lose
  # duplicate members before the canonical-byte check can see them.
  def self.completed_authority(authority_bytes, candidate_bytes, validation_now: Time.now)
    authority = JSON.parse(authority_bytes)
    return custody_authority(authority_bytes, authority, candidate_bytes, validation_now: validation_now) if authority['version'] == 3
    raise 'AUTHORITY_V1_START_ONLY_REFUSED' if authority.fetch('version') == 1
    exact_keys(authority, %w[version approval receipt records withoutAddress heldByAddress], 'date_authority_keys')
    raise 'date_authority_version' unless authority.fetch('version').is_a?(Integer) && authority.fetch('version') == 2
    receipt = authority.fetch('receipt')
    exact_keys(receipt, %w[version policy dataset apiHost apl countApl startTime endTime querySha256 candidateSha256 rowCount no_email matchedEvents authorityRecords withoutAddress held], 'date_authority_receipt_keys')
    raise 'date_authority_policy' unless receipt.fetch('version').is_a?(Integer) && receipt.fetch('version') == 2 && receipt.fetch('policy') == 'completed-deletion-start-v5'
    start_time = '2026-02-04T00:00:00.000Z'
    end_time = receipt.fetch('endTime')
    raise 'date_authority_range' unless receipt.fetch('startTime') == start_time && authority_time(end_time).utc.iso8601(3) == end_time && end_time > start_time && authority_time(end_time) <= validation_now
    filter = "['egghead-rails']\n| where _time >= datetime(#{start_time}) and _time < datetime(#{end_time})\n| where ['unknown.event'] in (\"user.deletion_started\", \"user.deletion_completed\")"
    apl = "#{filter}\n| project _time, event_time = ['unknown.timestamp'], email = ['unknown.email'], event = ['unknown.event'], user_id = ['unknown.user_id']\n| order by _time asc\n| limit #{AUTHORITY_ROW_LIMIT}"
    count_apl = "#{filter}\n| summarize row_count = count()"
    descriptor = { dataset: 'egghead-rails', apiHost: 'us-east-1.aws.edge.axiom.co', apl: apl, countApl: count_apl, startTime: start_time, endTime: end_time }
    raise 'date_authority_query' unless descriptor.all? { |name, value| receipt.fetch(name.to_s) == value }
    query_sha = Digest::SHA256.hexdigest(JSON.generate(descriptor))
    raise 'date_authority_query_sha' unless receipt.fetch('querySha256') == query_sha && authority.fetch('approval') == "axiom-query:#{query_sha}"
    raise 'date_authority_candidate' unless receipt.fetch('candidateSha256') == Digest::SHA256.hexdigest(candidate_bytes)
    candidates = JSON.parse(candidate_bytes)
    raise 'candidate_version' unless candidates.fetch('version') == 2
    targets = candidates.fetch('hmacs')
    raise 'candidate_hash' unless targets.uniq == targets && targets.all? { |h| h.match?(/\A[a-f0-9]{64}\z/) }
    events = authority.fetch('records')
    counters = %w[rowCount no_email matchedEvents authorityRecords withoutAddress].map { |name| receipt.fetch(name) }
    held = receipt.fetch('held')
    reasons = %w[noCompletedDeletion uncompletedLatestStart conflictingUserIds ambiguousStarts missingUserId]
    raise 'date_authority_counts' unless held.keys.sort == reasons.sort && (counters + held.values).all? { |value| value.is_a?(Integer) && value >= 0 && value <= 9007199254740991 }
    raise 'date_authority_coverage' unless receipt.fetch('authorityRecords') == events.length && receipt.fetch('matchedEvents') <= receipt.fetch('rowCount') && events.length <= receipt.fetch('matchedEvents') && held.values.sum + events.length == targets.length
    raise 'date_authority_row_limit' unless receipt.fetch('rowCount') < AUTHORITY_ROW_LIMIT
    raise 'date_authority_duplicates' unless events.map { |row| row.fetch('hmac') }.uniq.length == events.length
    held_by_address = authority.fetch('heldByAddress')
    raise 'date_authority_held_by_address' unless held_by_address.is_a?(Array) && held_by_address == held_by_address.uniq.sort && (held_by_address - targets).empty? && (held_by_address & events.map { |row| row.fetch('hmac') }).empty?
    without_address = authority.fetch('withoutAddress')
    accounts = without_address.map do |row|
      exact_keys(row, %w[account firstStartedAt firstCompletedAt lastCompletedAt], 'date_authority_account_keys')
      first, completed, last = row.fetch('firstStartedAt'), row.fetch('firstCompletedAt'), row.fetch('lastCompletedAt')
      raise 'date_authority_account_time' unless [first, completed, last].all? { |value| authority_time(value).utc.iso8601(3) == value } && first >= start_time && completed > first && last >= completed && last < end_time
      row.fetch('account')
    end
    raise 'date_authority_accounts' unless accounts.length == receipt.fetch('withoutAddress') && accounts == accounts.uniq.sort && accounts.all? { |value| value.match?(/\A[a-f0-9]{64}\z/) }
    events.each do |row|
      exact_keys(row, %w[hmac account erasedAt completedAt firstStartedAt lastCompletedAt source], 'date_authority_record_keys')
      raise 'date_authority_record_account' unless row.fetch('account').is_a?(String) && row.fetch('account').match?(/\A[a-f0-9]{64}\z/)
      raise 'date_authority_source' unless row.fetch('source') == 'axiom-completed-deletion-start' && targets.include?(row.fetch('hmac'))
      erased = row.fetch('erasedAt')
      completed = row.fetch('completedAt')
      first, last = row.fetch('firstStartedAt'), row.fetch('lastCompletedAt')
      raise 'date_authority_time' unless [erased, completed, first, last].all? { |value| authority_time(value).utc.iso8601(3) == value } && first >= start_time && erased >= first && completed > erased && last >= completed && last < end_time
    end
    raise 'AUTHORITY_NONCANONICAL' unless authority_bytes.b == canonical_authority_bytes(authority).b
    events
  end

  # Integer milliseconds match Date.now; rational arithmetic avoids float rounding at +1 ms.
  def self.custody_evidence_time(value, validation_now:)
    raise 'custody_time_evidence_time' unless value.is_a?(String) && authority_time(value).utc.iso8601(3) == value
    timestamp = authority_time(value)
    now_ms = (validation_now.to_r * 1000).floor
    raise 'custody_time_evidence_future' if timestamp.to_r * 1000 > now_ms + CUSTODY_EVIDENCE_CLOCK_SKEW_MS
    timestamp
  end

  def self.custody_authority(bytes, authority, candidate_bytes, validation_now:)
    exact_keys(authority, %w[version approval receipt records sources], 'custody_authority_keys')
    raise 'custody_authority_version' unless authority.fetch('version').is_a?(Integer) && authority.fetch('version') == 3
    sources = authority.fetch('sources')
    exact_keys(sources, %w[axiom custody], 'custody_sources_keys')
    axiom = sources.fetch('axiom')
    raise 'custody_axiom_version' unless axiom.fetch('version') == 2
    records = completed_authority(canonical_authority_bytes(axiom), candidate_bytes, validation_now: validation_now).dup
    original = records.to_h { |record| [record.fetch('hmac'), record] }
    targets = JSON.parse(candidate_bytes).fetch('hmacs')
    custody = sources.fetch('custody')
    exact_keys(custody, %w[version records], 'custody_input_keys')
    raise 'custody_input_version' unless custody.fetch('version').is_a?(Integer) && custody.fetch('version') == 1
    rows = custody.fetch('records')
    raise 'custody_duplicate_hmac' unless rows.is_a?(Array) && rows.map { |row| row.fetch('hmac') }.uniq.length == rows.length
    held = { 'AUTHORITY_SOURCE_CONFLICT' => 0, 'CUSTODY_ERASURE_TIME_UNPROVEN' => 0, 'ERASURE_TIME_UNKNOWN' => 0 }
    rows.each do |row|
      exact_keys(row, %w[hmac source erasedAt completedAt checksCompletedAt completionBasis timeEvidence postErase phaseBClean customerIoClean receiptSha256], 'custody_record_keys')
      raise 'custody_record_source' unless row.fetch('source') == 'custody-erase-receipt' && targets.include?(row.fetch('hmac'))
      flags = row.fetch('postErase')
      exact_keys(flags, %w[email_scrambled name_clear cannot_contact contacts_scrambled optouts_hashed], 'custody_post_flags')
      raise 'custody_not_clean' unless flags.values.all? { |value| value == true } && row.fetch('phaseBClean') == true && row.fetch('customerIoClean') == true
      erased = row.fetch('erasedAt')
      completed = row.fetch('completedAt')
      checked = row.fetch('checksCompletedAt')
      basis = row.fetch('completionBasis')
      raise 'custody_basis' unless %w[emitted-completion run-start-lower-bound readback-upper-bound].include?(basis)
      raise 'custody_time' unless [erased, checked, completed].compact.all? { |value| value.is_a?(String) && authority_time(value).utc.iso8601(3) == value } && erased >= axiom.fetch('receipt').fetch('startTime') && checked < axiom.fetch('receipt').fetch('endTime') && checked >= (completed || erased) && (completed.nil? || completed >= erased)
      raise 'custody_emitted_time' if basis == 'emitted-completion' && (completed.nil? || completed != erased)
      evidence = row.fetch('timeEvidence')
      raise 'custody_time_evidence' unless evidence.is_a?(Array)
      evidence.each do |item|
        exact_keys(item, %w[source recordedAt receiptSha256], 'custody_time_evidence_keys')
        raise 'custody_time_evidence_source' unless %w[issued-command cloudtrail-execute-command].include?(item.fetch('source'))
        value = item.fetch('recordedAt')
        custody_evidence_time(value, validation_now: validation_now)
        raise 'custody_time_evidence_after_query_end' if value >= axiom.fetch('receipt').fetch('endTime')
        raise 'custody_time_evidence_after_completion' if value > (completed || checked)
        raise 'custody_time_evidence_sha' unless item.fetch('receiptSha256').match?(/\A[a-f0-9]{64}\z/)
      end
      if basis == 'run-start-lower-bound'
        raise 'custody_lower_bound' unless evidence.any? { |item| item.fetch('source') == 'issued-command' } && evidence.map { |item| item.fetch('source') }.uniq.length == evidence.length && erased == (authority_time(evidence.map { |item| item.fetch('recordedAt') }.min) - Rational(CUSTODY_EVIDENCE_CLOCK_SKEW_MS, 1000)).utc.iso8601(3)
      else
        raise 'custody_time_evidence_unexpected' unless evidence.empty?
      end
      payload = row.reject { |name, _| name == 'receiptSha256' }
      raise 'custody_receipt_sha' unless row.fetch('receiptSha256') == Digest::SHA256.hexdigest(canonical_authority_bytes(payload))
      previous = original[row.fetch('hmac')]
      compared = basis == 'emitted-completion' ? [previous&.fetch('completedAt'), completed] : [previous&.fetch('erasedAt'), erased]
      conflict = previous && (basis == 'emitted-completion' ? (authority_time(compared[0]) - authority_time(compared[1])).abs : authority_time(erased) - authority_time(previous.fetch('erasedAt'))) > 1
      if basis == 'readback-upper-bound' || conflict
        records.reject! { |item| item.fetch('hmac') == row.fetch('hmac') }
        held[basis == 'readback-upper-bound' ? 'CUSTODY_ERASURE_TIME_UNPROVEN' : 'AUTHORITY_SOURCE_CONFLICT'] += 1
      elsif previous.nil?
        records << row
      elsif erased < previous.fetch('erasedAt')
        records.reject! { |item| item.fetch('hmac') == row.fetch('hmac') }
        records << row
      end
    end
    records.sort_by! { |row| row.fetch('hmac') }
    held['ERASURE_TIME_UNKNOWN'] = targets.length - records.length - held.fetch('AUTHORITY_SOURCE_CONFLICT') - held.fetch('CUSTODY_ERASURE_TIME_UNPROVEN')
    raise 'custody_coverage' unless held.values.all? { |value| value >= 0 }
    source_counts = { 'axiomCompletedDeletionStart' => records.count { |row| row.fetch('source') == 'axiom-completed-deletion-start' }, 'custodyEraseReceipt' => records.count { |row| row.fetch('source') == 'custody-erase-receipt' } }
    basis_counts = { 'emittedCompletion' => records.count { |row| row['completionBasis'] == 'emitted-completion' }, 'runStartLowerBound' => records.count { |row| row['completionBasis'] == 'run-start-lower-bound' } }
    expected = axiom.fetch('receipt').merge('version' => 3, 'policy' => 'completed-deletion-or-custody-v5', 'custodySha256' => Digest::SHA256.hexdigest(canonical_authority_bytes(custody)), 'authorityRecords' => records.length, 'authoritySources' => source_counts, 'custodyTimeBases' => basis_counts, 'held' => held)
    raise 'custody_resolution' unless canonical_authority_bytes(authority.fetch('receipt')) == canonical_authority_bytes(expected) && authority.fetch('approval') == axiom.fetch('approval') && authority.fetch('records') == records
    raise 'AUTHORITY_NONCANONICAL' unless bytes.b == canonical_authority_bytes(authority).b
    records
  end

  # Restore exact original bytes and verify pins before any model is read.
  # The bundle contains ciphertext input, never readable customer handoff data.
  def self.task_input(encoded, key, recipient, validation_now: Time.now)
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
    completed_authority(authority, candidate, validation_now: validation_now)
    { candidate: candidate, authority: authority, authority_sha: data.fetch('authoritySha256') }
  end
end
