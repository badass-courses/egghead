# Run only through an approved Rails SELECT-only reader wrapper. No writes.
# stdout is the private proof stream, never a human report. The wrapper captures
# it directly; addresses, hashes and source rows never enter diagnostic logs.
begin
  require_relative 'rails-erasure-cb-support'
rescue LoadError
  STDERR.puts('RETURNED_PAYER_PROOF_REFUSED step=load_support rows=0 code=support_file_missing')
  exit 1
end

module ReturnedPayerRailsProof
  # Says where a refusal happened: the step, how many of its rows were done, and a
  # code from this list. Never a value, an id, an address or an exception message.
  class Progress
    CODES = %w[
      candidate_path_invalid candidate_path_private candidate_mode_invalid candidate_keys
      candidate_format candidate_canonical candidate_scope_invalid suppression_key_missing
      suppression_key_conflict challenge_missing nested_transaction_refused source_id_invalid
      source_time_missing source_ban_unknown source_identity_column_missing source_hash_invalid
      source_hash_conflict
    ].freeze
    # By name: ActiveRecord isn't loaded when the support file is.
    ERRORS = {
      'ActiveRecord::QueryCanceled' => 'statement_timeout',
      'ActiveRecord::StatementInvalid' => 'statement_refused',
      'ActiveRecord::ConnectionNotEstablished' => 'connection_lost',
      'KeyError' => 'field_missing', 'JSON::ParserError' => 'not_json',
      'Errno::ENOENT' => 'file_missing', 'Errno::EACCES' => 'file_unreadable',
      'Errno::ELOOP' => 'file_is_a_link', 'Errno::EPIPE' => 'output_closed',
      'Errno::ENOSPC' => 'output_full'
    }.freeze

    def initialize
      start('read_candidates')
    end

    def start(step)
      @step = step
      @rows = 0
    end

    def each(rows)
      rows.each do |row|
        yield row
        @rows += 1
      end
    end

    def refusal(error)
      known = CODES.include?(error.message)
      code = known ? error.message : ERRORS.fetch(error.class.name, 'unexpected')
      "RETURNED_PAYER_PROOF_REFUSED step=#{@step} rows=#{@rows} code=#{code}"
    end
  end

  PAID_SQL = <<~SQL.freeze
    SELECT DISTINCT ur.user_id
    FROM users_roles ur
    JOIN roles r ON r.id = ur.role_id
      AND r.resource_type = 'Account'
      AND r.name IN ('account_member', 'account_owner')
    JOIN account_subscriptions s ON s.account_id = r.resource_id
    WHERE s.status = 'active'
      AND s.current_period_end > EXTRACT(EPOCH FROM CURRENT_TIMESTAMP)
  SQL

  # Proof v1 uses the bridge's compact recursively sorted JSON, not the
  # completed-authority v2 pretty-printed wire format.
  def self.sorted(value)
    return value.keys.sort.to_h { |key| [key, sorted(value.fetch(key))] } if value.is_a?(Hash)
    return value.map { |item| sorted(item) } if value.is_a?(Array)
    value
  end

  def self.canonical(value)
    JSON.generate(sorted(value)) + "\n"
  end

  def self.id(value)
    text = value.to_s
    raise 'source_id_invalid' unless /\A[1-9]\d*\z/.match?(text)
    text
  end

  def self.time(value)
    raise 'source_time_missing' if value.nil?
    return value.utc.iso8601(3) if value.respond_to?(:utc)
    Time.parse(value.to_s + (value.to_s.match?(/(?:Z|[+-]\d\d:\d\d)\z/) ? '' : ' UTC')).utc.iso8601(3)
  end

  def self.optional_time(value)
    value.nil? ? nil : time(value)
  end

  def self.scrubbed?(row)
    domain = Regexp.escape(User::DELETED_USER_EMAIL_DOMAIN)
    /\Auser_#{Regexp.escape(id(row.fetch('id')))}_[0-9a-f]{8}@#{domain}\z/.match?(row.fetch('email').to_s)
  end

  # The address DeleteUserService leaves on an opt-out, for the user or one of
  # their contacts. It keeps the hash of the address it replaced, so the two differ.
  # The original is gone, so a wrong hash beside a right address can't be seen here.
  def self.replacement_address(email)
    domain = Regexp.escape(User::DELETED_USER_EMAIL_DOMAIN)
    /\Auser_(?<user>[1-9]\d*)_[0-9a-f]{8}(?:_contact_(?<contact>[1-9]\d*))?@#{domain}\z/.match(email.to_s)
  end

  # Whether that address was written for this row's owner. A contact's has the id of
  # the user who had it, then its own id, except the main contact: it shares the user's.
  def self.replacement(match, kind, owner_id, row)
    return 'none' unless match
    own = !owner_id.nil? && match[:user] == owner_id &&
          (match[:contact].nil? || (kind == 'Contact' && match[:contact] == id(row.fetch('user_id'))))
    own ? 'own' : 'other'
  end

  def self.candidates(path)
    raise 'candidate_path_invalid' unless path && File.absolute_path(path) == path
    canonical_path = File.join(File.realpath(File.dirname(path)), File.basename(path))
    raise 'candidate_path_private' if canonical_path.split('/').any? { |part| %w[.brain .git].include?(part) }
    File.open(canonical_path, File::RDONLY | File::NOFOLLOW) do |file|
      raise 'candidate_mode_invalid' unless file.stat.file? && (file.stat.mode & 0o077).zero?
      bytes = file.read
      value = JSON.parse(bytes)
      ErasureCbSupport.exact_keys(value, %w[format hmacs], 'candidate_keys')
      raise 'candidate_format' unless value.fetch('format') == 'egghead-returned-payer-candidates/v1'
      raise 'candidate_canonical' unless bytes == canonical(value)
      hashes = value.fetch('hmacs')
      raise 'candidate_scope_invalid' unless hashes.is_a?(Array) && hashes.uniq.length == hashes.length && hashes.all? { |hash| hash.is_a?(String) && /\A[0-9a-f]{64}\z/.match?(hash) }
      hashes
    end
  end

  def self.capture(progress, env = ENV)
    hashes = candidates(env['RETURNED_LIFT_CANDIDATES_FILE'])
    key = ErasureCbSupport.suppression_key(env)
    challenge = env['RETURNED_LIFT_PROOF_CHALLENGE'].to_s
    raise 'challenge_missing' if challenge.empty?
    progress.start('open_transaction')
    db = ActiveRecord::Base.connection
    raise 'nested_transaction_refused' unless db.open_transactions.zero?
    old_logger = ActiveRecord::Base.logger
    ActiveRecord::Base.logger = nil
    begin
      db.transaction(isolation: :repeatable_read) do
        db.execute('SET TRANSACTION READ ONLY')
        db.execute("SET LOCAL TIME ZONE 'UTC'")
        captured_at = Time.now.utc.iso8601(3)
        subjects = hashes.to_h { |hash| [hash, { 'hmac' => hash, 'paid' => false, 'liveUsers' => [], 'bindings' => [], 'oauthOnly' => false }] }

        progress.start('load_payers')
        paid = {}
        progress.each(db.select_all(PAID_SQL).to_a) { |row| paid[id(row.fetch('user_id'))] = true }

        progress.start('load_contacts')
        contact_owners = {}
        progress.each(db.select_all('SELECT id, user_id FROM contacts ORDER BY id').to_a) do |row|
          contact_owners[id(row.fetch('id'))] = row['user_id']
        end

        progress.start('load_change_requests')
        # Kept private: only times leave here, never the address asked for.
        requested = Hash.new { |all, pair| all[pair] = [] }
        progress.each(db.select_all('SELECT user_id, email, created_at FROM email_change_requests ORDER BY id').to_a) do |row|
          next if row['email'].to_s.strip.empty?
          hash = ErasureCbSupport.hash_email(row.fetch('email'), key)
          next unless subjects.key?(hash)
          requested[[id(row.fetch('user_id')), hash]] << time(row.fetch('created_at'))
        end

        progress.start('load_users')
        by_id = {}
        oauth = {}
        progress.each(db.select_all('SELECT id, email, created_at, updated_at, current_sign_in_at, is_banned, provider FROM users ORDER BY id').to_a) do |row|
          uid = id(row.fetch('id'))
          by_id[uid] = row
          next if row['email'].to_s.strip.empty? || scrubbed?(row)
          hash = ErasureCbSupport.hash_email(row.fetch('email'), key)
          subject = subjects[hash]
          next unless subject
          raise 'source_ban_unknown' unless [true, false, nil].include?(row['is_banned'])
          subject.fetch('liveUsers') << {
            'railsUserId' => uid, 'identityHmac' => hash, 'createdAt' => time(row.fetch('created_at')),
            'scrubbed' => false, 'banned' => row['is_banned'] == true,
            'plainAddress' => row['email'] == ErasureCbSupport.normalize_email(row['email']),
            # Moves on any signed-in request, and when staff view as this person.
            'lastActiveAt' => optional_time(row.fetch('current_sign_in_at')),
            'addressRequestedAt' => requested.fetch([uid, hash], []).sort
          }
          subject['paid'] ||= paid.key?(uid)
          oauth[hash] = true unless row['provider'].to_s.empty?
        end

        progress.start('load_opt_outs')
        without_hash = 0
        # Both pre-archive raw mailkick and the approved hash-preserving archive
        # are supported. Existing hash evidence must never be silently replaced.
        names = db.columns('mailkick_opt_outs').map(&:name)
        raise 'source_identity_column_missing' unless names.include?('email_hmac') || names.include?('email')
        identity = %w[email_hmac email].select { |name| names.include?(name) }
        progress.each(db.select_all("SELECT id, user_id, user_type, created_at, #{identity.join(', ')} FROM mailkick_opt_outs ORDER BY id").to_a) do |row|
          hash = row['email_hmac']
          stand_in = replacement_address(row['email'])
          if hash.nil?
            next if row['email'].to_s.strip.empty?
            if stand_in
              without_hash += 1
              next
            end
            hash = ErasureCbSupport.hash_email(row.fetch('email'), key)
          end
          raise 'source_hash_invalid' unless hash.is_a?(String) && /\A[0-9a-f]{64}\z/.match?(hash)
          if !row['email'].to_s.strip.empty? && !stand_in && hash != ErasureCbSupport.hash_email(row['email'], key)
            raise 'source_hash_conflict'
          end
          subject = subjects[hash]
          next unless subject
          kind = %w[User Contact].include?(row['user_type']) ? row['user_type'] : 'unlinked'
          owner_id = kind == 'Contact' ? contact_owners[row['user_id'].to_s] : kind == 'User' ? row['user_id'] : nil
          owner_id = id(owner_id) unless owner_id.nil?
          owner = owner_id && by_id[owner_id]
          subject.fetch('bindings') << {
            'optOutId' => id(row.fetch('id')), 'kind' => kind, 'ownerUserId' => owner_id,
            # DeleteUserService opts the user out, then replaces the address, and always
            # has. So an opt-out it wrote is from while the account still had the address.
            # Deleting changes the row's address and updated_at, never created_at.
            'createdAt' => optional_time(row.fetch('created_at')),
            'replacement' => replacement(stand_in, kind, owner_id, row),
            'owner' => owner && { 'railsUserId' => id(owner.fetch('id')), 'scrubbed' => scrubbed?(owner), 'updatedAt' => time(owner.fetch('updated_at')) }
          }
        end
        subjects.each_value { |subject| subject['oauthOnly'] = subject.fetch('bindings').empty? && oauth.key?(subject.fetch('hmac')) }

        progress.start('commit_read')
        { 'format' => 'egghead-returned-payer-proof/v2', 'capturedAt' => captured_at, 'challenge' => challenge, 'complete' => true,
          'coverage' => %w[users mailkick_opt_outs contacts oauth email_change_requests],
          'optOutsWithoutHash' => without_hash, 'subjects' => subjects.values }
      end
    ensure
      ActiveRecord::Base.logger = old_logger
    end
  end
end

progress = ReturnedPayerRailsProof::Progress.new
begin
  proof = ReturnedPayerRailsProof.canonical(ReturnedPayerRailsProof.capture(progress))
  progress.start('write')
  STDOUT.write(proof)
  # Without this a full disk or a closed pipe shows only after the script ends.
  STDOUT.flush
rescue StandardError => e
  STDERR.puts(progress.refusal(e))
  exit! 1
end
