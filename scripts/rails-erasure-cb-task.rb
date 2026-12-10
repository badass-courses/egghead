# ECS one-off bootstrap. All reviewed sources arrive in the inline code bundle.
# Capture before Rails boots: only recipient ciphertext reaches saved stdout.
require 'json'
require 'openssl'
require 'tmpdir'
require_relative 'rails-erasure-cb-support'

ERASURE_CB_TRANSPORT_OUTPUT = STDOUT.dup
# Share one instant between pre-boot task-input and post-boot authority validation.
ERASURE_CB_VALIDATION_NOW = Time.now
error_output = STDERR.dup
STDOUT.reopen(File::NULL, 'w')
STDERR.reopen(File::NULL, 'w')
$stdout = STDOUT
$stderr = STDERR
begin
  recipient = ErasureCbSupport.recipient_key(ENV['ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM'])
  input = ErasureCbSupport.task_input(ENV.fetch('ERASURE_TASK_INPUT_B64'), ErasureCbSupport.suppression_key, recipient, validation_now: ERASURE_CB_VALIDATION_NOW)
  Dir.mktmpdir('erasure-custody-') do |dir|
    candidate_path = File.join(dir, 'candidates.json')
    authority_path = File.join(dir, 'authority.json')
    File.open(candidate_path, File::WRONLY | File::CREAT | File::EXCL, 0600) { |file| file.write(input.fetch(:candidate)) }
    File.open(authority_path, File::WRONLY | File::CREAT | File::EXCL, 0600) { |file| file.write(input.fetch(:authority)) }
    ENV['ERASURE_CANDIDATE_FILE'] = candidate_path
    ENV['ERASURE_DATE_AUTHORITY_FILE'] = authority_path
    ENV['ERASURE_DATE_AUTHORITY_SHA256'] = input.fetch(:authority_sha)
    ENV['ERASURE_RAILS_EVIDENCE_OUT'] = File.join(dir, 'rails.sealed')
    # Also refuse accidental database writes made during Rails boot.
    ENV['PGOPTIONS'] = [ENV['PGOPTIONS'], '-c default_transaction_read_only=on'].compact.join(' ')
    require File.join(Dir.pwd, 'config', 'environment')
    load File.join(__dir__, 'rails-erasure-cb-evidence.rb')
  end
rescue StandardError, SystemExit
  error_output.write(JSON.generate({ event: 'rails_task_failed', code: 'RAILS_TASK_BOOTSTRAP_INVALID' }) + "\n")
  error_output.flush
  exit 1
ensure
  ERASURE_CB_TRANSPORT_OUTPUT.close unless ERASURE_CB_TRANSPORT_OUTPUT.closed?
  error_output.close unless error_output.closed?
end
