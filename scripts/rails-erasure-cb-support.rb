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
    { candidate: candidate, authority: authority, authority_sha: data.fetch('authoritySha256') }
  end
end
