# Run only through an approved Rails SELECT-only reader wrapper. No writes.
# stdout is the private proof stream, never a human report. The wrapper captures
# it directly; addresses, hashes and source rows never enter diagnostic logs.
require_relative 'rails-erasure-cb-support'

module ReturnedPayerRailsProof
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
    return value.utc.iso8601(3) if value.respond_to?(:utc)
    Time.parse(value.to_s + (value.to_s.match?(/(?:Z|[+-]\d\d:\d\d)\z/) ? '' : ' UTC')).utc.iso8601(3)
  end

  def self.scrubbed?(row)
    domain = Regexp.escape(User::DELETED_USER_EMAIL_DOMAIN)
    /\Auser_#{Regexp.escape(id(row.fetch('id')))}_[0-9a-f]{8}@#{domain}\z/.match?(row.fetch('email').to_s)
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

  def self.capture(env = ENV)
    hashes = candidates(env['RETURNED_LIFT_CANDIDATES_FILE'])
    key = ErasureCbSupport.suppression_key(env)
    challenge = env.fetch('RETURNED_LIFT_PROOF_CHALLENGE')
    raise 'challenge_missing' if challenge.empty?
    db = ActiveRecord::Base.connection
    raise 'nested_transaction_refused' unless db.open_transactions.zero?
    old_logger = ActiveRecord::Base.logger
    ActiveRecord::Base.logger = nil
    begin
      db.transaction(isolation: :repeatable_read) do
        db.execute('SET TRANSACTION READ ONLY')
        db.execute("SET LOCAL TIME ZONE 'UTC'")
        captured_at = Time.now.utc.iso8601(3)
        users = db.select_all('SELECT id, email, created_at, updated_at, is_banned, provider FROM users ORDER BY id').to_a
        contacts = db.select_all('SELECT id, user_id FROM contacts ORDER BY id').to_a
        # Both pre-archive raw mailkick and the approved hash-preserving archive
        # are supported. Existing hash evidence must never be silently replaced.
        names = db.columns('mailkick_opt_outs').map(&:name)
        raise 'source_identity_column_missing' unless names.include?('email_hmac') || names.include?('email')
        identity = %w[email_hmac email].select { |name| names.include?(name) }
        optouts = db.select_all("SELECT id, user_id, user_type, #{identity.join(', ')} FROM mailkick_opt_outs ORDER BY id").to_a
        paid = db.select_all(PAID_SQL).to_a.map { |row| id(row.fetch('user_id')) }.to_h { |value| [value, true] }
        by_id = users.to_h { |row| [id(row.fetch('id')), row] }
        contact_owners = contacts.to_h { |row| [id(row.fetch('id')), row['user_id']] }
        subjects = hashes.to_h { |hash| [hash, { 'hmac' => hash, 'paid' => false, 'liveUsers' => [], 'bindings' => [], 'oauthOnly' => false }] }
        oauth = {}
        users.each do |row|
          next if row['email'].to_s.strip.empty? || scrubbed?(row)
          hash = ErasureCbSupport.hash_email(row.fetch('email'), key)
          subject = subjects[hash]
          next unless subject
          uid = id(row.fetch('id'))
          raise 'source_ban_unknown' unless [true, false, nil].include?(row['is_banned'])
          subject.fetch('liveUsers') << { 'railsUserId' => uid, 'identityHmac' => hash, 'createdAt' => time(row.fetch('created_at')), 'scrubbed' => false, 'banned' => row['is_banned'] == true }
          subject['paid'] ||= paid.key?(uid)
          oauth[hash] = true unless row['provider'].to_s.empty?
        end
        optouts.each do |row|
          hash = row['email_hmac']
          if hash.nil?
            next if row['email'].to_s.strip.empty?
            hash = ErasureCbSupport.hash_email(row.fetch('email'), key)
          end
          raise 'source_hash_invalid' unless hash.is_a?(String) && /\A[0-9a-f]{64}\z/.match?(hash)
          if !row['email'].to_s.strip.empty? && hash != ErasureCbSupport.hash_email(row['email'], key)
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
            'owner' => owner && { 'railsUserId' => id(owner.fetch('id')), 'scrubbed' => scrubbed?(owner), 'updatedAt' => time(owner.fetch('updated_at')) }
          }
        end
        subjects.each_value { |subject| subject['oauthOnly'] = subject.fetch('bindings').empty? && oauth.key?(subject.fetch('hmac')) }
        { 'format' => 'egghead-returned-payer-proof/v1', 'capturedAt' => captured_at, 'challenge' => challenge, 'complete' => true,
          'coverage' => %w[users mailkick_opt_outs contacts oauth], 'subjects' => subjects.values }
      end
    ensure
      ActiveRecord::Base.logger = old_logger
    end
  end
end

begin
  STDOUT.write(ReturnedPayerRailsProof.canonical(ReturnedPayerRailsProof.capture))
rescue StandardError
  STDERR.puts('RETURNED_PAYER_PROOF_REFUSED: no private diagnostics emitted')
  exit 1
end
