class MailerWorker
  include Sidekiq::Worker
  sidekiq_options queue: 'mailers', retry: 3

  def perform(user_id)
  end
end
