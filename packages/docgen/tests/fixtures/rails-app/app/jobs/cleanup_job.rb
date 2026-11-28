class CleanupJob < ApplicationJob
  queue_as :maintenance

  def perform(older_than)
  end
end
