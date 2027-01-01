# Plain-Ruby fixture runner. All model/connection boundaries are in-memory stubs.
require 'date'
require 'json'
require 'time'
require_relative '../../rails-erasure-cb-support' unless defined?(ErasureCbSupport)

vectors = JSON.parse(File.read(File.join(__dir__, 'normalization-vectors.json')))
vectors.fetch('cases').each do |row|
  raise 'normalization_vector' unless ErasureCbSupport.normalize_email(row.fetch('input')) == row.fetch('normalized')
  raise 'hmac_vector' unless ErasureCbSupport.hash_email(row.fetch('input'), vectors.fetch('key')) == row.fetch('hmac')
end

class FixtureRow
  def initialize(data); @data = data; end
  def [](key)
    value = @data[key.to_s]
    return value && Date.iso8601(value) if key.to_s == 'currentPeriodEnd'
    key.to_s == 'expires_on' && value ? Time.iso8601(value) : value
  end
  def has_attribute?(key); @data.key?(key.to_s); end
  def method_missing(name, *args)
    return super unless args.empty? && @data.key?(name.to_s)
    value = @data.fetch(name.to_s)
    # As the models of AccountSubscription and Account do (StandInStripeId).
    return nil if value.is_a?(String) && value.match?(/\A(?:sub|cus)_(?:gift_)?not_in_stripe/)
    name.to_s.end_with?('_at') && value ? Time.iso8601(value) : value
  end
  def respond_to_missing?(name, include_private = false); @data.key?(name.to_s) || super; end
end
class FixtureRelation
  def initialize(rows); @rows = rows; end
  def select(*_fields); self; end
  def where(conditions); self.class.new(@rows.select { |row| conditions.all? { |key, value| matches?(row[key.to_s], value) } }); end
  def matches?(cell, value)
    return value.include?(cell) if value.is_a?(Array)
    return !cell.nil? && value.cover?(Time.iso8601(cell)) if value.is_a?(Range)
    cell == value
  end
  def count(&block); block ? to_a.count(&block) : @rows.length; end
  def find_each; @rows.each { |row| yield FixtureRow.new(row) }; end
  def to_a; @rows.map { |row| FixtureRow.new(row) }; end
  def each(&block); to_a.each(&block); end
  def find_by(conditions); where(conditions).to_a.first; end
end
class FixtureModel
  DATA = JSON.parse(File.read(ENV.fetch('ERASURE_FIXTURE_MODELS', File.join(__dir__, 'rails-models.json'))))
  def self.all
    if ENV['ERASURE_FIXTURE_QUERY_MARKER']
      File.write(ENV.fetch('ERASURE_FIXTURE_QUERY_MARKER'), 'query attempted')
      raise 'fixture_query_forbidden'
    end
    FixtureRelation.new(DATA.fetch(name))
  end
  def self.select(*fields); all.select(*fields); end
  def self.where(conditions); all.where(conditions); end
  def self.column_names; DATA.fetch(name).flat_map(&:keys).uniq; end
end
module ActiveRecord
  class Base
    class << self; attr_accessor :logger; end
    self.logger = :fixture_logger
    def self.transaction; yield; end
    def self.connection; self; end
    def self.execute(sql); raise 'write_attempted' unless sql == 'SET TRANSACTION READ ONLY'; end
  end
end
class User < FixtureModel; end
module Mailkick; class OptOut < FixtureModel; end; end
class Contact < FixtureModel; end
class Subscription < FixtureModel; end
class Account < FixtureModel
  def self.with_role(role, user)
    raise 'fixture_private_association_error' if ENV['ERASURE_FIXTURE_RAISE'] == '1'
    raise 'role' unless role == :account_owner
    where(owner_user_id: user.id)
  end
end
class AccountSubscription < FixtureModel; end
class SellablePurchase < FixtureModel; end
class Gift < FixtureModel; end
class AccountUser < FixtureModel; end
class Transaction < FixtureModel; end
class LessonView < FixtureModel; end
class SeriesProgress < FixtureModel; end
class SessionActivation < FixtureModel; end
module Doorkeeper; class AccessToken < FixtureModel; end; class AccessGrant < FixtureModel; end; end
at_exit { raise 'logger_not_restored' unless ActiveRecord::Base.logger == :fixture_logger }
load File.expand_path('../../rails-erasure-cb-evidence.rb', __dir__) unless ENV['ERASURE_FIXTURE_MODELS_ONLY'] == '1'
