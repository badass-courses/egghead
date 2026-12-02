# Shared pure boundary helpers. No Rails, database, network or provider calls.
require 'json'
require 'openssl'

module ErasureCbSupport
  def self.normalize_email(email)
    email.to_s.strip.downcase
  end

  def self.hash_email(email, key)
    normalized = normalize_email(email)
    raise 'empty_identity' if normalized.empty?
    OpenSSL::HMAC.hexdigest('SHA256', key, normalized)
  end

  def self.seal(payload, key)
    cipher = OpenSSL::Cipher.new('aes-256-gcm')
    cipher.encrypt
    cipher.key = OpenSSL::KDF.hkdf(key, salt: 'egghead-erasure-cb-v1', info: 'private-target-plan', length: 32, hash: 'SHA256')
    iv = OpenSSL::Random.random_bytes(12)
    cipher.iv = iv
    cipher.auth_data = ''
    encrypted = cipher.update(JSON.generate(payload)) + cipher.final
    JSON.generate({ iv: iv.unpack1('H*'), tag: cipher.auth_tag.unpack1('H*'), ciphertext: encrypted.unpack1('H*') })
  end
end
