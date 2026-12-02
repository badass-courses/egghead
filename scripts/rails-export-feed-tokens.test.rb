# Offline Rails-runner contract. Synthetic users only, no Rails or DB required.
require 'tmpdir'
require 'stringio'
SyntheticUser = Struct.new(:id, :email, :authentication_token, :created_at, keyword_init: true)
require 'openssl'
require 'digest'

class User
  class << self
    attr_accessor :rows
    def transaction(isolation:)
      raise 'not a repeatable snapshot' unless isolation == :repeatable_read
      yield
    end
    def connection; self; end
    def execute(sql)
      raise 'unexpected SQL' unless sql == 'SET TRANSACTION READ ONLY'
    end
    def where; self; end
    def not(**); self; end
    def find_each(&block); rows.each(&block); end
  end
end
script = File.expand_path('rails-export-feed-tokens.rb', __dir__)
key = 'synthetic-feed-export-key'
ENV['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'] = key
capture = StringIO.new
original_stdout = $stdout
$stdout = capture
begin
  Dir.mktmpdir('feed-export-contract') do |dir|
    file = File.join(dir, 'export.csv')
    email = " \tΟΣ@EXAMPLE.TEST\r\n\0"
    User.rows = [SyntheticUser.new(id: 101, email: email, authentication_token: 'synthetic-token', created_at: Time.utc(2026, 12, 2, 1, 2, 3, 123456))]
    ARGV.replace([file])
    load script
    lines = File.readlines(file, chomp: true).map { |line| line.split(',') }
    raise 'wrong header' unless lines[0] == %w[rails_user_id token_sha256 email_sha256 email_hmac source_user_created_at]
    raise 'original source microseconds lost' unless lines[1][4] == '2026-12-02T01:02:03.123456Z'
    raise 'wrong HMAC' unless lines[1][3] == OpenSSL::HMAC.hexdigest('SHA256', key, email.strip.downcase)
    raise 'wrong token digest' unless lines[1][1] == Digest::SHA256.hexdigest('synthetic-token')
    raise 'private output mode lost' unless File.stat(file).mode & 0o777 == 0o600
    raise 'raw identity leaked' if File.read(file).include?('@') || File.read(file).include?('synthetic-token')
    original = File.read(file)
    begin
      load script
      raise 'overwrote existing export'
    rescue Errno::EEXIST
      raise 'changed original export' unless File.read(file) == original
    end
    partial = File.join(dir, 'partial.csv')
    User.rows << SyntheticUser.new(id: 102, email: nil, authentication_token: 'other-token')
    ARGV.replace([partial])
    [nil, '', " \t\r\n", "\0\v\f"].each do |missing_email|
      User.rows.last.email = missing_email
      begin
        load script
        raise 'accepted missing source identity'
      rescue RuntimeError => error
        raise unless error.message.include?('source email missing')
        raise 'partial export left behind' if File.exist?(partial)
      end
    end
    ENV.delete('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY')
    begin
      load script
      raise 'accepted missing key'
    rescue KeyError
      raise 'missing key created a file' if File.exist?(partial)
    end
  end
ensure
  $stdout = original_stdout
end
puts 'Rails feed export contract passed: hash parity, private output, no overwrite, no partial export, missing-key refusal'
