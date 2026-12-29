# Renders StripeMailer.stripe_customer_receipt the way Rails sent it: the mailer, the
# responsive_email layout and the pinned Premailer delivery interceptor. No Rails boot,
# database or delivery. Uses the renewal fixture's pinned Gemfile (its lock needs Ruby >= 3.2):
#   BUNDLE_GEMFILE=../../renewal/fixtures/Gemfile bundle exec ruby render-rails.rb \
#     /path/to/egghead-rails /path/to/receipt
require "logger"
require "json"
require "digest"
require "action_mailer"
require "active_support/time"
require "premailer/rails"

source, output = ARGV
abort "Expected Rails checkout and receipt output directory" unless source && output
# The initializer asks Rails only for the checkout's path.
module Rails
  def self.root = @root ||= Pathname.new(ARGV.first).expand_path
end
load File.join(source, "config/initializers/premailer.rb")
# The layout runs no app helpers without @include_unsubscribe, which this mailer never sets.
$LOAD_PATH.unshift(File.join(__dir__, "../../renewal/fixtures/helpers"))
require "application_helper"
ActionMailer::Base.append_view_path(File.join(source, "app/views"))
ActionMailer::Base.delivery_method = :test
ActionMailer::Base.perform_deliveries = false

# The mailer's only collaborators: a connection checkout and AccountSubscription.find.
module ActiveRecord
  module Pool
    def self.with_connection = yield
  end

  class Base
    def self.connection_pool = Pool
  end
end

class AccountSubscription
  class << self
    attr_accessor :current

    def find(_id) = current
  end
end
load File.join(source, "app/mailers/mail_markdown.rb")
load File.join(source, "app/mailers/application_mailer.rb")
load File.join(source, "app/mailers/stripe_mailer.rb")
# config/application.rb: config.time_zone = "Central Time (US & Canada)".
Time.zone = "Central Time (US & Canada)"
# The template links /stylesheets/egghead-email.css. Premailer's file-system loader reads
# Rails.root/public; with no Rails booted it reads public/ under the working directory.
source = File.expand_path(source)
output = File.expand_path(output)
Dir.chdir(source)

# amount and created_at are the newest Transaction's (Stripe balance transaction) values;
# count is how many transactions the account has, which picks the subject. interval and
# interval_count are the Stripe plan's. Rails stores only plan.interval in the column the
# mailer reads (Stripe::AccountSubscriptionUpdater and EggheadNextAccountCreator:
# `interval: stripe_subscription.plan&.interval`); interval_count never reaches the mail.
def render_receipt(cents:, paid_at:, count:, interval:, interval_count: 1)
  transaction = Struct.new(:amount, :created_at).new(cents, Time.zone.at(paid_at))
  transactions = Struct.new(:last, :count).new(transaction, count)
  owner = Struct.new(:email).new("owner@example.invalid")
  account = Struct.new(:transactions, :owner).new(transactions, owner)
  AccountSubscription.current = Struct.new(:account, :interval).new(account, interval)
  message = StripeMailer.stripe_customer_receipt("synthetic").message
  # The app's delivery interceptor; run it explicitly without delivering anything.
  Premailer::Rails::Hook.perform(message)
  { cents: cents, paid_at: paid_at, count: count, interval: interval, interval_count: interval_count,
    subject: message.subject, from: message[:from].to_s, to: message[:to].to_s,
    tag: message["X-PM-Tag"].to_s, classification: message["X-egghead-classification"].to_s,
    parts: message.parts.map(&:mime_type),
    html: message.html_part.decoded, text: message.text_part.decoded }
end

# Premailer generates the text part and word-wraps it at 65 columns, so where a line
# breaks depends on the amount and date. Capture the text as it enters word_wrap; the
# app fills the slots and then wraps and tidies it exactly as Premailer does.
module CaptureBeforeWrap
  def word_wrap(txt, line_length)
    $before_wrap = [txt.dup, line_length]
    super
  end
end
Premailer.prepend(CaptureBeforeWrap)

AMOUNT = "__EGGHEAD_RECEIPT_AMOUNT__"
DATE = "__EGGHEAD_RECEIPT_DATE__"
# Sentinels that occur nowhere else in the template. 2031-07-04 04:30 UTC is July 03 in Chicago.
prototype = render_receipt(cents: 9_876_543, paid_at: 1_940_905_800, count: 1, interval: "year")
before_wrap, line_length = $before_wrap
abort "Expected Premailer's 65-column wrap" unless line_length == 65
sentinels = { "$98,765.43" => AMOUNT, "July 03, 2031" => DATE }
html = prototype[:html].dup
text = before_wrap.dup
sentinels.each do |value, slot|
  abort "Sentinel #{value} must occur once in the HTML" unless html.scan(value).length == 1
  abort "Sentinel #{value} must occur once before the wrap" unless text.scan(value).length == 1
  html.sub!(value, slot)
  text.sub!(value, slot)
end

source_files = %w[config/initializers/premailer.rb config/application.rb app/mailers/mail_markdown.rb app/mailers/application_mailer.rb
  app/mailers/stripe_mailer.rb app/services/stripe/account_subscription_updater.rb
  app/services/egghead_next_account_creator.rb app/views/layouts/responsive_email.html.erb
  app/views/layouts/responsive_email.text.erb app/views/stripe_mailer/stripe_customer_receipt.html.erb
  public/stylesheets/egghead-email.css]
# Chicago dates: December 05 2026 noon; March 08 2026 01:59 CST (DST starts at 02:00);
# December 31 2025 23:59:59 CST (already January 1 in UTC); September 01 2026;
# November 01 2026 00:30 CDT (DST ends at 02:00).
cases = [
  { cents: 25_000, paid_at: 1_796_493_600, count: 1, interval: "year" },
  { cents: 3_600, paid_at: 1_772_956_740, count: 2, interval: "month" },
  { cents: 123_456, paid_at: 1_767_247_199, count: 3, interval: "year" },
  { cents: 5, paid_at: 1_788_274_800, count: 2, interval: "month" },
  { cents: 100_000_000, paid_at: 1_793_511_000, count: 2, interval: "year" },
  # Quarterly Pro: a month plan with interval_count 3.
  { cents: 12_000, paid_at: 1_796_493_600, count: 2, interval: "month", interval_count: 3 },
]
fixture = {
  premailer_config: Premailer::Rails.config.slice(:preserve_styles, :remove_ids, :generate_text_part),
  time_zone: Time.zone.tzinfo.name,
  versions: %w[actionmailer actionview premailer-rails premailer nokogiri mail].to_h { |name| [name, Gem.loaded_specs.fetch(name).version.to_s] },
  sources: source_files.to_h { |path| [path, Digest::SHA256.file(File.join(source, path)).hexdigest] },
  rendered: cases.map { |input| render_receipt(**input) },
}
File.write(File.join(output, "fixtures/rails-rendered.json"), JSON.pretty_generate(fixture) + "\n")
File.write(File.join(output, "templates.ts"),
  "// Generated by fixtures/render-rails.rb from StripeMailer.stripe_customer_receipt, the\n" +
  "// responsive layout and its pinned Premailer delivery interceptor. No mail is delivered.\n" +
  "export const amountSlot = #{JSON.generate(AMOUNT)};\n" +
  "export const dateSlot = #{JSON.generate(DATE)};\n" +
  "export const htmlTemplate = #{JSON.generate(html)};\n" +
  "/** The generated text part as it enters Premailer's word_wrap (65 columns). */\n" +
  "export const textBeforeWrap = #{JSON.generate(text)};\n")
puts "Rendered synthetic receipts; no Rails application boot, database or delivery"
