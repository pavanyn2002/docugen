from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger

scheduler = BackgroundScheduler()


@scheduler.scheduled_job('cron', hour=3)
def purge_sessions():
    pass


@scheduler.scheduled_job('interval', minutes=5, id='poll-inbox')
def poll():
    pass


def tidy():
    pass


scheduler.add_job(tidy, 'cron', day_of_week='mon-fri', hour=5)
scheduler.add_job(tidy, trigger=CronTrigger.from_crontab('15 2 * * *'), id='tidy-nightly')
scheduler.add_job(tidy, 'interval', seconds=INTERVAL)
