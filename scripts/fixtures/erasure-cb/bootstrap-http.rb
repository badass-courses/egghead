# Test-only S3 transport. The production loader still enforces HTTPS and hashes.
require 'net/http'
require 'openssl'
class Net::HTTP
  def self.start(host, port, **options)
    http = new(host, port)
    options.each { |name, value| http.public_send("#{name}=", value) }
    yield http
  end
  def get(path)
    raise 'unexpected_bundle_host' unless address == 'fixture.s3.us-east-1.amazonaws.com' && port == 443
    raise 'bundle_tls' unless use_ssl? && verify_mode == OpenSSL::SSL::VERIFY_PEER && verify_hostname && min_version == OpenSSL::SSL::TLS1_2_VERSION
    raise 'bundle_path' unless path.start_with?('/bundle.gz?')
    body = File.binread(ENV.fetch('ERASURE_FIXTURE_BUNDLE_FILE'))
    body += 'tampered' if ENV['ERASURE_FIXTURE_CORRUPT_BUNDLE'] == '1'
    Struct.new(:code, :body).new(ENV.fetch('ERASURE_FIXTURE_HTTP_STATUS', '200'), body)
  end
end
