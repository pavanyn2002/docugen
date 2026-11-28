every 1.day, at: '4:30 am' do
  rake "reports:daily"
end

every '0 0 1 * *' do
  runner "Billing.close_month"
end
