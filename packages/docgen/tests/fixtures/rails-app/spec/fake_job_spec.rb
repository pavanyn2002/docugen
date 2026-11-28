class FakeJob < ApplicationJob
  queue_as :never
end
