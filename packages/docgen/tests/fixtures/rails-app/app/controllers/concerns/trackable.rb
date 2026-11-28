module Trackable
  extend ActiveSupport::Concern

  included do
    before_action :track_visit
  end
end
