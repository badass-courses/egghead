# Run inside the Rails application, never on the CourseBuilder host:
#   bin/rails runner /approved/path/rails-export-feed-tokens.rb /private/new-export.csv
# The existing suppression key is read from the Rails process environment only.
# No raw token, email or key leaves Rails. Output is exclusive, mode 0600.
require 'digest'
require 'openssl'
require 'time'

key = ENV.fetch('EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY')
raise 'Erasure suppression key is empty' if key.empty?
path = ARGV.fetch(0)
count = 0
created = false
begin
  File.open(path, File::WRONLY | File::CREAT | File::EXCL, 0o600) do |file|
    created = true
    file.puts 'rails_user_id,token_sha256,email_sha256,email_hmac,source_user_created_at'
    User.transaction(isolation: :repeatable_read) do
      User.connection.execute('SET TRANSACTION READ ONLY')
      User.where.not(authentication_token: [nil, '']).find_each do |user|
        email = user.email
        raise 'Feed source email missing; export is incomplete' unless email.is_a?(String) && !email.strip.empty?
        normalized = email.strip.downcase
        # This token is a field of the Rails User record. Do not substitute
        # updated_at or export time for its original row creation. An old user
        # with a later token rotation has no new-record proof from this schema.
        source_created_at = user.created_at&.utc&.iso8601(6)
        # Integer, lowercase hex or UTC ISO timestamp: no CSV separators.
        file.puts [user.id, Digest::SHA256.hexdigest(user.authentication_token),
                   Digest::SHA256.hexdigest(normalized), OpenSSL::HMAC.hexdigest('SHA256', key, normalized), source_created_at].join(',')
        count += 1
      end
    end
    file.flush
    file.fsync
  end
rescue StandardError
  # Never leave a partial export that a later full sync could mistake for complete.
  File.unlink(path) if created && File.exist?(path)
  raise
end
puts "Exported #{count} hash-only feed rows"
