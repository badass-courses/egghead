# Invoke through the approved ECS bootstrap so Rails boot output is suppressed.
# Read-only Postgres transaction, no callbacks, saves, provider calls or stdout rows.
require 'json'
require 'openssl'
require 'digest'
require 'time'
require_relative 'rails-erasure-cb-support'

begin
  ErasureCbSupport.fact_family('setup')
  transport_output = defined?(ERASURE_CB_TRANSPORT_OUTPUT) ? ERASURE_CB_TRANSPORT_OUTPUT : STDOUT.dup
  STDOUT.reopen(File::NULL, 'w')
  $stdout = STDOUT
  old_logger = defined?(ActiveRecord::Base) ? ActiveRecord::Base.logger : nil
  recipient = ErasureCbSupport.recipient_key(ENV['ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM'])
  key = ErasureCbSupport.suppression_key
  ErasureCbSupport.fact_family('authority')
  candidate_bytes = File.binread(ENV.fetch('ERASURE_CANDIDATE_FILE'))
  request = JSON.parse(candidate_bytes)
  raise 'candidate_version' unless request.fetch('version') == 2
  targets = request.fetch('hmacs')
  raise 'candidate_hash' unless targets.uniq == targets && targets.all? { |h| h.match?(/\A[a-f0-9]{64}\z/) }
  # This file is custody-reviewed erasure-event evidence. Mailkick.created_at is
  # NOT assumed to be an erasure event: it can be an earlier marketing opt-out.
  # It only confirms that a deletion in the log was this address's (see below).
  authority_bytes = File.binread(ENV.fetch('ERASURE_DATE_AUTHORITY_FILE'))
  raise 'date_authority_sha' unless Digest::SHA256.hexdigest(authority_bytes) == ENV.fetch('ERASURE_DATE_AUTHORITY_SHA256')
  authority = JSON.parse(authority_bytes)
  validation_now = defined?(ERASURE_CB_VALIDATION_NOW) ? ERASURE_CB_VALIDATION_NOW : Time.now
  events = ErasureCbSupport.completed_authority(authority_bytes, candidate_bytes, validation_now: validation_now)
  axiom = authority.fetch('version') == 3 ? authority.fetch('sources').fetch('axiom') : authority
  deletions_by_account = axiom.fetch('withoutAddress').to_h { |row| [row.fetch('account'), row] }
  held_by_address = axiom.fetch('heldByAddress')
  ActiveRecord::Base.logger = nil
  hash_email = ->(email) { ErasureCbSupport.hash_email(email, key) }
  user_ids = Hash.new { |h, k| h[k] = [] }
  facts = []
  optout_bindings = Hash.new { |h, k| h[k] = [] }
  unresolved_bindings = Hash.new(0)
  hashed_opt_outs = Hash.new { |h, k| h[k] = [] }
  live_users = Hash.new { |h, k| h[k] = [] }
  unhashed_bindings = Hash.new { |h, k| h[k] = [] }
  # Whose address it was, if the log still named both. Custody receipts don't say, so
  # this comes from the log even when a receipt gives the date.
  logged_accounts = axiom.fetch('records').to_h { |row| [row.fetch('hmac'), row.fetch('account')] }
  logged_digests = logged_accounts.keys.group_by { |digest| logged_accounts.fetch(digest) }
  logged_owners = {}
  scrambled = ->(email) { /\Auser_\d+_[0-9a-f]{8}@example\.com\z/.match?(email.to_s) }
  own_scrambled = ->(user) { /\Auser_#{user.id}_[0-9a-f]{8}@example\.com\z/.match?(user.email.to_s) }
  iso = ->(value) { value&.utc&.iso8601(3) }
  # Rails often never heard that a plan ended. Stripe can say it, and for a plan that Stripe
  # never had, the time it was paid until: the same two as in sql/rails-kept-file.sql. A
  # gift, or a plan made by hand, has a made-up id, and the model answers nil for it.
  answer = ->(id, paid_until) { { stripeId: id.to_s.start_with?('sub_') ? id : nil, paidUntil: iso.call(paid_until) } }
  old_plan_paid_until = lambda do |sub|
    last_day = sub[:currentPeriodEnd]
    [last_day && Time.utc(last_day.year, last_day.month, last_day.day) + 86_400, sub[:expires_on]].compact.max
  end
  # Rails no longer logs the address of a deletion. The deletion itself opts the
  # account out before it replaces the address, so a hashed opt-out made between
  # the logged start and end shows whose address it erased. Only the login's own
  # opt-out does: the account's contacts are opted out too, and somebody else can
  # be using a contact's address. The account's own log can then date it. Only if
  # everything else agrees too: the log never names this
  # address, no custody receipt speaks for it, its opt-outs name one account, and
  # that account is erased under its own id. Anything else stays without a date.
  # An older opt-out proves nothing: the address or the deletion may have been
  # another one. Rails takes both times from the same clock, so there's no margin.
  deletion_by_account = lambda do |digest, users, bindings, unresolved, custody|
    ids = bindings.map(&:first).uniq
    next nil if custody || unresolved.positive? || held_by_address.include?(digest) || ids.length != 1
    owner = users.find { |user| user.id == ids.first }
    next nil unless owner && own_scrambled.call(owner)
    deletion = deletions_by_account[ErasureCbSupport.rails_account_hmac(owner.id, key)]
    next nil unless deletion
    # Its first deletion only. Two workers can run it. The one that gets the row lock
    # first opts out and commits, and neither completes before that.
    window = deletion.fetch('firstStartedAt')..deletion.fetch('firstCompletedAt')
    deletion if hashed_opt_outs[digest].any? { |made_at| window.cover?(made_at) }
  end
  # Whether nobody can reach this account by address any more: it has only its own
  # scrambled one. A second contact has the same address with its own id in it.
  only_own_scrambled_address = lambda do |user|
    next false unless own_scrambled.call(user)
    ErasureCbSupport.fact_family('contacts')
    contacts = Contact.where(user_id: user.id).select(:id, :email).to_a
    contacts.any? { |contact| contact[:email] == user.email } &&
      contacts.all? { |contact| [user.email, user.email.sub('@', "_contact_#{contact.id}@")].include?(contact[:email]) }
  end
  # Rails can run a deletion again. If its runs end within ten minutes of the first
  # start, activity counts from the end, because a client can still get a token while
  # the deletion runs. Otherwise the person can have come back in between, and it
  # counts from the start. The same ten minutes as DELETION_RUNS_MS in erasure-cb-model.ts.
  deletion_runs_seconds = 10 * 60
  count_from = lambda do |record|
    next nil unless record
    started_at = record['firstStartedAt'] || record.fetch('erasedAt')
    # A receipt has one completion, or only the time its run can't have started before.
    ended_at = record['lastCompletedAt'] || record['completedAt'] || started_at
    Time.iso8601(ended_at) - Time.iso8601(started_at) <= deletion_runs_seconds ? ended_at : started_at
  end
  # What the account did in Rails after its deletion. A failed read
  # stops the whole export, so a zero here was read. No session row proves little:
  # Rails removes it when somebody signs out.
  activity_since = lambda do |user, since|
    from = Time.iso8601(since)
    ErasureCbSupport.fact_family('activity')
    [LessonView, SeriesProgress].sum { |model| model.where(user_id: user.id, updated_at: from..).count } +
      [Doorkeeper::AccessToken, Doorkeeper::AccessGrant].sum { |model| model.where(resource_owner_id: user.id, created_at: from..).count } +
      SessionActivation.where(user_id: user.id, created_at: from..).count
  end
  # Asking for a sign-in link makes an account, also if nobody ever clicks it. Whether
  # this is such an account: it still has the mark that only the link takes away, no
  # sign-in, no change since it was made, and nothing that belongs to it. Its contact and
  # its role `user` come with every account, so they don't count. Rails writes the row
  # again when it makes that contact and the mark, so its two times are a little apart. A
  # column that isn't there counts as used, except for `stripe_customer_id`, which this
  # Rails doesn't have: the pass looks for customers by address itself.
  unused_columns = %w[current_sign_in_at last_sign_in_at confirmed_at managed_subscription_id discord_id]
  never_used_columns = unused_columns + %w[sign_in_count created_at updated_at]
  made_within_seconds = 5
  never_used = lambda do |user|
    next false unless never_used_columns.all? { |name| user.has_attribute?(name) }
    next false unless user[:sign_in_count] == 0 && unused_columns.all? { |name| user[name].nil? }
    next false unless user.created_at && user.updated_at && (0..made_within_seconds).cover?(user.updated_at - user.created_at)
    next false unless user.respond_to?(:unverified_email?) && user.unverified_email?
    next false if user.has_attribute?(:stripe_customer_id) && !user[:stripe_customer_id].to_s.empty?
    ErasureCbSupport.fact_family('activity')
    [Subscription, AccountUser, SellablePurchase, Gift, Transaction, LessonView, SeriesProgress, SessionActivation].all? { |model| model.where(user_id: user.id).count.zero? } &&
      [Doorkeeper::AccessToken, Doorkeeper::AccessGrant].all? { |model| model.where(resource_owner_id: user.id).count.zero? } &&
      Account.with_role(:account_owner, user).to_a.empty?
  end
  ErasureCbSupport.fact_family('transaction')
  ActiveRecord::Base.transaction do
    ActiveRecord::Base.connection.execute('SET TRANSACTION READ ONLY')
    ErasureCbSupport.fact_family('users')
    User.select(:id, :email).find_each do |user|
      next if ErasureCbSupport.normalize_email(user.email).empty?
      logged_digests.fetch(ErasureCbSupport.rails_account_hmac(user.id, key), []).each { |logged| logged_owners[logged] = user.id }
      digest = hash_email.call(user.email)
      if targets.include?(digest)
        user_ids[digest] << user.id
        live_users[digest] << user.id unless scrambled.call(user.email)
      end
    end
    # Resolve the stable person from the original opt-out, even after Rails has
    # scrambled User.email. Match by HMAC in Ruby, never SQL email collation.
    ErasureCbSupport.fact_family('optouts')
    Mailkick::OptOut.where(active: true, list: nil).find_each do |optout|
      ErasureCbSupport.fact_family('optouts')
      stored_hmac = optout.has_attribute?(:email_hmac) ? optout[:email_hmac] : nil
      next if stored_hmac.to_s.empty? && ErasureCbSupport.normalize_email(optout.email).empty?
      digest = stored_hmac.to_s.empty? ? hash_email.call(optout.email) : stored_hmac
      raise 'optout_hmac_invalid' unless /\A[a-f0-9]{64}\z/.match?(digest)
      next unless targets.include?(digest)
      hashed = !stored_hmac.to_s.empty?
      if optout.user_type == 'User'
        user_ids[digest] << optout.user_id
        unhashed_bindings[digest] << optout.user_id unless hashed
        optout_bindings[digest] << [optout.user_id, 'login']
        hashed_opt_outs[digest] << iso.call(optout.created_at) if hashed && optout.created_at
      elsif optout.user_type == 'Contact'
        ErasureCbSupport.fact_family('contacts')
        contact = Contact.select(:id, :user_id).find_by(id: optout.user_id)
        if contact&.user_id
          user_ids[digest] << contact.user_id
          unhashed_bindings[digest] << contact.user_id unless hashed
          optout_bindings[digest] << [contact.user_id, 'contact']
        else
          unresolved_bindings[digest] += 1
        end
      end
      ErasureCbSupport.fact_family('optouts')
    end
    targets.each do |digest|
      ErasureCbSupport.fact_family('bound_users')
      user_fields = %w[id email first_name last_name can_contact created_at current_sign_in_at last_sign_in_at]
      user_fields += %w[current_sign_in_ip last_sign_in_ip] & User.column_names
      user_fields << 'stripe_customer_id' if User.column_names.include?('stripe_customer_id')
      bound_ids = optout_bindings[digest].map(&:first).uniq
      # The log says whose address it was, if it names both. Otherwise the opt-outs do.
      own_id = logged_accounts.key?(digest) ? logged_owners[digest] : (bound_ids.first if bound_ids.length == 1)
      own = own_id && unresolved_bindings[digest].zero? ? User.where(id: own_id).select(user_fields).to_a.first : nil
      newer_ids = live_users[digest].uniq - bound_ids - [own_id]
      # Somebody can have had the address before, and have been deleted too. Rails then
      # made no new opt-out for the later account. Such an older account counts for
      # nothing, but only if it's deleted under its own id and its opt-out is hashed.
      older_ids = bound_ids - [own_id]
      older_deleted = older_ids.empty? || ((older_ids & unhashed_bindings[digest]).empty? &&
        User.where(id: older_ids).select(:id, :email).to_a.count { |user| own_scrambled.call(user) } == older_ids.length)
      # A deleted (scrambled) account whose address someone's newer account uses now.
      # Every fact below is then the deleted account's alone. The newer accounts are
      # only named and dated. resolvedRailsUserId stays nil, so a pass that doesn't
      # know these two fields still holds the person. So does any other account.
      others = user_ids[digest].compact.uniq - [own_id] - newer_ids - older_ids
      apart = own && own_scrambled.call(own) && newer_ids.any? && older_deleted && others.empty?
      newer_accounts = []
      if apart
        users = [own]
        newer_fields = %w[id created_at] | ((never_used_columns + %w[stripe_customer_id]) & User.column_names)
        User.where(id: newer_ids).select(newer_fields).to_a.each do |user|
          newer_accounts << { railsUserId: user.id.to_s, createdAt: iso.call(user.created_at), neverUsed: never_used.call(user) }
        end
        ErasureCbSupport.fact_family('bound_users')
      else
        users = User.where(id: user_ids[digest].compact.uniq).select(user_fields).to_a
      end
      # If the log says whose address it was, the facts have to be that account's. The
      # opt-out alone can lead to an older account. Then nobody is resolved here.
      identified = apart || !logged_accounts.key?(digest) || users.map(&:id) == [logged_owners[digest]]
      customers = []
      subscriptions = []
      subscription_ids = []
      purchases = []
      live_subscription_count = 0
      complete = users.length == 1 && identified
      users.each do |user|
        ErasureCbSupport.fact_family('bound_users')
        # Present in some live revisions, absent in the checked-in Rails schema.
        customers << user[:stripe_customer_id] if user.has_attribute?(:stripe_customer_id)
        ErasureCbSupport.fact_family('subscriptions')
        Subscription.where(user_id: user.id).find_each do |sub|
          customers << sub.stripe_id if sub.stripe_id.to_s.start_with?('cus_')
          subscription_ids << sub.stripe_subscription_id if sub.stripe_subscription_id.to_s.start_with?('sub_')
          live_subscription_count += 1 if sub.cancelled_on.nil? && sub.state.to_s != 'canceled'
          complete = false if sub.created_at.nil?
          subscriptions << { createdAt: iso.call(sub.created_at), live: sub.cancelled_on.nil? && sub.state.to_s != 'canceled', **answer.call(sub.stripe_subscription_id, old_plan_paid_until.call(sub)) } if sub.created_at
        end
        ErasureCbSupport.fact_family('accounts')
        Account.with_role(:account_owner, user).each do |account|
          ErasureCbSupport.fact_family('accounts')
          customers << account.stripe_customer_id
          ErasureCbSupport.fact_family('account_subscriptions')
          AccountSubscription.where(account_id: account.id).find_each do |subscription|
            subscription_ids << subscription.stripe_subscription_id if subscription.stripe_subscription_id.to_s.start_with?('sub_')
            live_subscription_count += 1 unless %w[canceled cancelled incomplete_expired].include?(subscription.status.to_s)
            complete = false if subscription.created_at.nil?
            subscriptions << { createdAt: iso.call(subscription.created_at), live: !%w[canceled cancelled incomplete_expired].include?(subscription.status.to_s), **answer.call(subscription.stripe_subscription_id, subscription[:current_period_end] && Time.at(subscription[:current_period_end])) } if subscription.created_at
          end
        end
        ErasureCbSupport.fact_family('purchases')
        SellablePurchase.where(user_id: user.id).find_each do |purchase|
          complete = false if purchase.created_at.nil?
          charge_id = purchase.stripe_id.to_s
          purchases << { createdAt: iso.call(purchase.created_at), unrefunded: purchase.purchase_state != 'refunded', selfInitiated: true, chargeId: charge_id.match?(/\A(?:ch|py)_[A-Za-z0-9]+\z/) ? charge_id : nil } if purchase.created_at
        end
        ErasureCbSupport.fact_family('gifts')
        Gift.where(user_id: user.id).find_each do |gift|
          complete = false if gift.created_at.nil?
          # Gift.user is the recipient assigned by Gift::Claim, not proof of who paid.
          # No refund flag: preserve conservatively, never certify a self-initiated purchase.
          purchases << { createdAt: iso.call(gift.created_at), unrefunded: true, selfInitiated: false } if gift.created_at
        end
      end
      ErasureCbSupport.fact_family('bindings')
      bound = optout_bindings[digest].uniq
      if apart
        bound = bound.select { |bound_id, _| bound_id == own_id }
        # Without an opt-out of the login's own, the log is what binds it.
        bound << [own_id, 'log'] unless bound.any? { |_, source| source == 'login' } || !logged_accounts.key?(digest)
      end
      bindings = bound.map do |bound_id, source|
        owner = users.find { |user| user.id == bound_id }
        unresolved_bindings[digest] += 1 unless owner
        # A dangling identity is unresolved evidence, not permission to discard
        # one side of a collision and authorize the surviving identity.
        { railsUserId: bound_id.to_s, optOutSource: source, scrambled: !!owner && scrambled.call(owner.email),
          namesClear: !!owner && %w[first_name last_name].all? { |name| owner.has_attribute?(name) && owner[name].to_s.strip.empty? },
          canContact: owner && owner.has_attribute?(:can_contact) ? owner[:can_contact] : nil,
          otherLiveUsers: live_users[digest].uniq.count { |id| id != bound_id } }
      end
      ErasureCbSupport.fact_family('authority')
      custody_records = authority.dig('sources', 'custody', 'records') || []
      by_account = deletion_by_account.call(digest, users, optout_bindings[digest], unresolved_bindings[digest], custody_records.any? { |row| row.fetch('hmac') == digest })
      source_record = events.find { |row| row.fetch('hmac') == digest }
      source_record ||= by_account && by_account.merge('erasedAt' => by_account.fetch('firstStartedAt'), 'source' => 'axiom-completed-deletion-start')
      # A custody row rejected by the existing resolver must not be reopened by
      # the clockless fallback (including unresolved upper-bound evidence).
      unresolved_custody = source_record.nil? && custody_records.find { |row| row.fetch('hmac') == digest }
      upper_bound = unresolved_custody && unresolved_custody.fetch('completionBasis') == 'readback-upper-bound'
      authority_conflict = !!unresolved_custody && !upper_bound
      # Every association read above must succeed. Any error aborts this read-only
      # transaction and emits no evidence; temporal ambiguity does not flip this.
      extra = { preAxiomReadComplete: true, preAxiomLiveSubscriptions: live_subscription_count, preAxiomUnresolvedBindings: unresolved_bindings[digest], preAxiomBindings: bindings, resolvedRailsUserId: users.length == 1 && identified && !apart ? users.first.id.to_s : nil, railsUserCount: users.length + newer_accounts.length + (apart ? older_ids.length : 0), authorityConflict: authority_conflict, custodyUnresolvedUpperBound: !!upper_bound }
      if source_record
        extra[:authoritySource] = source_record.fetch('source')
        # A custody receipt doesn't say either of these.
        extra[:firstDeletionStartedAt] = source_record['firstStartedAt']
        extra[:lastDeletionCompletedAt] = source_record['lastCompletedAt']
      end
      extra.merge!(ownRailsUserId: own.id.to_s, newerRailsAccounts: newer_accounts) if apart
      # An opt-out or a contact can lead here too. Only the login says who has the address.
      extra[:loginAtAddress] = users.length == 1 && live_users[digest].include?(users.first.id)
      extra[:onlyOwnScrambledAddress] = users.length == 1 && only_own_scrambled_address.call(users.first)
      # Rails keeps the latest sign-in and the one before it, each with its IP address.
      # The addresses themselves stay here.
      sign_ins = users.flat_map { |u| [u.current_sign_in_at, u.last_sign_in_at] }.compact
      extra[:previousSignInAt] = sign_ins.length > 1 ? iso.call(sign_ins.sort[-2]) : nil
      ips = users.flat_map { |u| %i[current_sign_in_ip last_sign_in_ip].map { |name| u.has_attribute?(name) ? u[name].to_s : '' } }
      extra[:sameSignInIp] = users.length == 1 && ips.uniq.length == 1 && !ips.first.empty?
      since = count_from.call(source_record)
      extra[:activityAfterDeletion] = activity_since.call(users.first, since) if since && users.length == 1 && identified
      erasure_at = source_record&.fetch('erasedAt')
      erasure_at = Time.iso8601(erasure_at).utc.iso8601(3) if erasure_at
      ErasureCbSupport.fact_family('facts')
      facts << { hmac: digest, evidence: extra.merge({ erasureAt: erasure_at, userCreatedAt: iso.call(users.first&.created_at), lastSignInAt: iso.call(sign_ins.max), subscriptionIds: subscription_ids.compact.uniq, customerIds: customers.compact.uniq.select { |id| id.match?(/\Acus_[A-Za-z0-9]+\z/) }, subscriptions: subscriptions, purchases: purchases, coverage: complete ? 'complete' : 'partial' }) }
    end
    ErasureCbSupport.fact_family('transaction')
  end
  ErasureCbSupport.task_stage('encode')
  payload = { version: 2, capturedAt: Time.now.utc.iso8601(3), candidateSha256: Digest::SHA256.hexdigest(candidate_bytes), erasureDateAuthority: authority.fetch('approval'), erasureAuthoritySha256: Digest::SHA256.hexdigest(authority_bytes), facts: facts }
  sealed = ErasureCbSupport.seal(payload, key)
  ErasureCbSupport.task_stage('transport')
  transported = ErasureCbSupport.transport(sealed, recipient)
  File.open(ENV.fetch('ERASURE_RAILS_EVIDENCE_OUT'), File::WRONLY | File::CREAT | File::EXCL, 0600) { |file| file.write(sealed) }
  ErasureCbSupport.write_transport(transport_output, transported)
rescue
  # The bootstrap owns the single sanitized event and needs the original class,
  # not the SystemExit that the standalone reader uses for its legacy failure.
  raise if defined?(ERASURE_CB_TASK_PROGRESS)
  warn JSON.generate({ event: 'rails_erasure_evidence_failed', code: 'RAILS_READ_OR_AUTHORITY_INVALID' })
  exit 1
ensure
  ActiveRecord::Base.logger = old_logger if defined?(ActiveRecord::Base) && defined?(old_logger)
  transport_output.close if defined?(transport_output) && transport_output && !transport_output.closed?
end
