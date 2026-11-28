from celery import Celery, shared_task
from celery.schedules import crontab
from datetime import timedelta

app = Celery('app')


@app.task
def send_welcome(user_id):
    pass


@shared_task(name='billing.charge', bind=True, queue='payments')
def charge(self, order_id):
    pass


# @app.task
# def retired():
#     pass


@app.task(
    max_retries=3,
)
def rebuild_index():
    pass


app.conf.beat_schedule = {
    'nightly-report': {
        'task': 'app.tasks.rebuild_index',
        'schedule': crontab(minute=0, hour='*/3'),
    },
    'heartbeat': {
        'task': 'app.tasks.send_welcome',
        'schedule': 30.0,
    },
    'sweep': {
        'task': 'billing.charge',
        'schedule': timedelta(minutes=5),
    },
    'dynamic': {
        'task': 'billing.charge',
        'schedule': settings.SWEEP_INTERVAL,
    },
}


@app.on_after_configure.connect
def setup_periodic_tasks(sender, **kwargs):
    sender.add_periodic_task(10.0, send_welcome.s(1), name='ping every 10')
