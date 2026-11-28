Rails.application.routes.draw do
  # get 'retired', to: 'legacy#show'
  root 'home#index'

  get 'health', to: 'health#show'
  get '/about' => 'pages#about'
  match 'search', to: 'search#run', via: [:get, :post]
  post "webhooks/#{Rails.env}", to: 'webhooks#create'

  concern :commentable do
    resources :comments, only: [:index, :create]
  end

  resources :articles, param: :slug, concerns: :commentable do
    member do
      post :publish
    end
    collection do
      get 'drafts'
    end
    get :preview, on: :member
    resource :favorite, only: %i[create destroy]
  end

  resource :profile, only: [:show, :update]

  namespace :admin do
    resources :reports, only: [:index, :show]
    draw :admin
  end

  scope '/api', module: 'api' do
    scope path: 'v1' do
      resources :tags, only: :index, path: 'labels'
    end
  end

  scope PREFIX do
    get 'dynamic', to: 'dynamic#show'
  end

  mount Sidekiq::Web => '/sidekiq'
  devise_for :users

  description = <<~TEXT
    get 'inside-heredoc', to: 'nope#nope'
  TEXT
end
