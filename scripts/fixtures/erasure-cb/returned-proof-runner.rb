# Synthetic DB transport only. No proof classification or permission logic here.
require 'json'
require 'time'
DATA_ROWS = JSON.parse(File.read(ENV.fetch('RETURNED_PROOF_FIXTURE')))
TRACE = []
class User
  DELETED_USER_EMAIL_DOMAIN = 'example.com'.freeze
end
class ReturnedProofDb
  def open_transactions = DATA_ROWS.fetch('openTransactions', 0)
  def transaction(isolation:)
    raise 'wrong_isolation' unless isolation == :repeatable_read
    TRACE << 'repeatable_read'
    result = yield
    raise ActiveRecord::ConnectionNotEstablished, 'payer@example.invalid' if DATA_ROWS['fail'] == 'commit'
    result
  ensure
    File.write(ENV.fetch('RETURNED_PROOF_TRACE'), JSON.generate(TRACE))
  end
  def execute(sql)
    raise 'write_refused' unless ['SET TRANSACTION READ ONLY', "SET LOCAL TIME ZONE 'UTC'"].include?(sql)
    TRACE << sql
  end
  def columns(table)
    raise 'wrong_table' unless table == 'mailkick_opt_outs'
    DATA_ROWS.fetch('columns', %w[email email_hmac]).map { |name| Struct.new(:name).new(name) }
  end
  def select_all(sql)
    raise 'not_read_only' unless TRACE.include?('SET TRANSACTION READ ONLY')
    table = if sql.start_with?('SELECT id, email, created_at')
      'users'
    elsif sql.start_with?('SELECT id, user_id FROM contacts')
      'contacts'
    elsif sql.start_with?('SELECT user_id, email, created_at FROM email_change_requests')
      'requests'
    elsif sql.include?('FROM mailkick_opt_outs')
      'optouts'
    elsif sql.include?('FROM users_roles')
      'paid'
    else
      raise 'unexpected_sql'
    end
    TRACE << table
    raise ActiveRecord::QueryCanceled, 'payer@example.invalid' if DATA_ROWS['timeout'] == table
    raise 'synthetic_private_failure payer@example.invalid' if DATA_ROWS['fail'] == table
    DATA_ROWS.fetch(table)
  end
end
module ActiveRecord
  class QueryCanceled < StandardError; end
  class ConnectionNotEstablished < StandardError; end
  class Base
    def self.connection = (@connection ||= ReturnedProofDb.new)
    class << self
      attr_accessor :logger
    end
  end
end
load ARGV.fetch(0)
