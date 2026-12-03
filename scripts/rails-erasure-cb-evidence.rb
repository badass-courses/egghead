# Invoke through the approved ECS bootstrap so Rails boot output is suppressed.
# Read-only Postgres transaction, no callbacks, saves, provider calls or stdout rows.
require 'json'
require 'openssl'
require 'digest'
require 'time'
require_relative 'rails-erasure-cb-support'

begin
  transport_output = defined?(ERASURE_CB_TRANSPORT_OUTPUT) ? ERASURE_CB_TRANSPORT_OUTPUT : STDOUT.dup
  STDOUT.reopen(File::NULL, 'w')
  $stdout = STDOUT
  old_logger = defined?(ActiveRecord::Base) ? ActiveRecord::Base.logger : nil
  recipient = ErasureCbSupport.recipient_key(ENV['ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM'])
  key = ErasureCbSupport.suppression_key
  candidate_bytes = File.binread(ENV.fetch('ERASURE_CANDIDATE_FILE'))
  request = JSON.parse(candidate_bytes)
  raise 'candidate_version' unless request.fetch('version') == 2
  targets = request.fetch('hmacs')
  raise 'candidate_hash' unless targets.uniq == targets && targets.all? { |h| h.match?(/\A[a-f0-9]{64}\z/) }
  # This file is custody-reviewed erasure-event evidence. Mailkick.created_at is
  # NOT assumed to be an erasure event: it can be an earlier marketing opt-out.
  authority_bytes = File.binread(ENV.fetch('ERASURE_DATE_AUTHORITY_FILE'))
  raise 'date_authority_sha' unless Digest::SHA256.hexdigest(authority_bytes) == ENV.fetch('ERASURE_DATE_AUTHORITY_SHA256')
  authority = JSON.parse(authority_bytes)
  raise 'date_authority' unless authority.fetch('version') == 1 && !authority.fetch('approval').to_s.empty?
  events = authority.fetch('records')
  raise 'date_authority_duplicates' unless events.map { |row| row.fetch('hmac') }.uniq.length == events.length
  events.each do |row|
    raise 'date_authority_source' unless row.fetch('source') == 'axiom-deletion-started' && row.fetch('hmac').match?(/\A[a-f0-9]{64}\z/)
    raise 'date_authority_timezone' unless row.fetch('erasedAt').match?(/(?:Z|[+-]\d{2}:\d{2})\z/)
    Time.iso8601(row.fetch('erasedAt'))
  end
  dates = events.to_h { |row| [row.fetch('hmac'), row.fetch('erasedAt')] }
  ActiveRecord::Base.logger = nil
  hash_email = ->(email) { ErasureCbSupport.hash_email(email, key) }
  user_ids = Hash.new { |h, k| h[k] = [] }
  facts = []
  iso = ->(value) { value&.utc&.iso8601(3) }
  ActiveRecord::Base.transaction do
    ActiveRecord::Base.connection.execute('SET TRANSACTION READ ONLY')
    User.select(:id, :email).find_each do |user|
      next if ErasureCbSupport.normalize_email(user.email).empty?
      digest = hash_email.call(user.email)
      user_ids[digest] << user.id if targets.include?(digest)
    end
    # Resolve the stable person from the original opt-out, even after Rails has
    # scrambled User.email. Match by HMAC in Ruby, never SQL email collation.
    Mailkick::OptOut.where(active: true, list: nil).find_each do |optout|
      next if ErasureCbSupport.normalize_email(optout.email).empty?
      digest = hash_email.call(optout.email)
      next unless targets.include?(digest)
      if optout.user_type == 'User'
        user_ids[digest] << optout.user_id
      elsif optout.user_type == 'Contact'
        contact = Contact.select(:id, :user_id).find_by(id: optout.user_id)
        user_ids[digest] << contact.user_id if contact&.user_id
      end
    end
    targets.each do |digest|
      user_fields = %w[id created_at current_sign_in_at last_sign_in_at]
      user_fields << 'stripe_customer_id' if User.column_names.include?('stripe_customer_id')
      users = User.where(id: user_ids[digest].compact.uniq).select(user_fields).to_a
      customers = []
      subscriptions = []
      subscription_ids = []
      purchases = []
      complete = users.length == 1
      users.each do |user|
        # Present in some live revisions, absent in the checked-in Rails schema.
        customers << user[:stripe_customer_id] if user.has_attribute?(:stripe_customer_id)
        Subscription.where(user_id: user.id).find_each do |sub|
          customers << sub.stripe_id if sub.stripe_id.to_s.start_with?('cus_')
          subscription_ids << sub.stripe_subscription_id if sub.stripe_subscription_id.to_s.start_with?('sub_')
          complete = false if sub.created_at.nil?
          subscriptions << { createdAt: iso.call(sub.created_at), live: sub.cancelled_on.nil? && sub.state.to_s != 'canceled' } if sub.created_at
        end
        Account.with_role(:account_owner, user).each do |account|
          customers << account.stripe_customer_id
          AccountSubscription.where(account_id: account.id).find_each do |subscription|
            subscription_ids << subscription.stripe_subscription_id if subscription.stripe_subscription_id.to_s.start_with?('sub_')
            complete = false if subscription.created_at.nil?
            subscriptions << { createdAt: iso.call(subscription.created_at), live: subscription.status == 'active' } if subscription.created_at
          end
        end
        SellablePurchase.where(user_id: user.id).find_each do |purchase|
          complete = false if purchase.created_at.nil?
          purchases << { createdAt: iso.call(purchase.created_at), unrefunded: purchase.purchase_state != 'refunded', selfInitiated: true } if purchase.created_at
        end
        Gift.where(user_id: user.id).find_each do |gift|
          complete = false if gift.created_at.nil?
          # Gift.user is the recipient assigned by Gift::Claim, not proof of who paid.
          # No refund flag: preserve conservatively, never certify a self-initiated purchase.
          purchases << { createdAt: iso.call(gift.created_at), unrefunded: true, selfInitiated: false } if gift.created_at
        end
      end
      erasure_at = dates[digest]
      erasure_at = Time.iso8601(erasure_at).utc.iso8601(3) if erasure_at
      facts << { hmac: digest, evidence: { erasureAt: erasure_at, userCreatedAt: iso.call(users.first&.created_at), lastSignInAt: iso.call(users.flat_map { |u| [u.current_sign_in_at, u.last_sign_in_at] }.compact.max), subscriptionIds: subscription_ids.compact.uniq, customerIds: customers.compact.uniq.select { |id| id.match?(/\Acus_[A-Za-z0-9]+\z/) }, subscriptions: subscriptions, purchases: purchases, coverage: complete ? 'complete' : 'partial' } }
    end
  end
  payload = { version: 2, capturedAt: Time.now.utc.iso8601(3), candidateSha256: Digest::SHA256.hexdigest(candidate_bytes), erasureDateAuthority: authority.fetch('approval'), erasureAuthoritySha256: Digest::SHA256.hexdigest(authority_bytes), facts: facts }
  sealed = ErasureCbSupport.seal(payload, key)
  File.open(ENV.fetch('ERASURE_RAILS_EVIDENCE_OUT'), File::WRONLY | File::CREAT | File::EXCL, 0600) { |file| file.write(sealed) }
  transport_output.write(ErasureCbSupport.transport(sealed, recipient) + "\n")
  transport_output.flush
rescue
  warn JSON.generate({ event: 'rails_erasure_evidence_failed', code: 'RAILS_READ_OR_AUTHORITY_INVALID' })
  exit 1
ensure
  ActiveRecord::Base.logger = old_logger if defined?(ActiveRecord::Base) && defined?(old_logger)
  transport_output.close if defined?(transport_output) && transport_output && !transport_output.closed?
end
