class ArticlesController < ApplicationController
  include Trackable

  skip_before_action :authenticate_user!, only: [:index, :show]
  before_action :set_article, only: %i[show update destroy publish]
  before_action :require_editor, except: [:index, :show, :drafts]

  def index
  end

  def show
  end

  def publish
  end
end
