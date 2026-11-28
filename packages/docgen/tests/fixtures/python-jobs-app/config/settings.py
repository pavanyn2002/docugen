from celery.schedules import crontab

CELERY_BEAT_SCHEDULE = {
    'weekly-digest': {
        'task': 'app.tasks.send_welcome',
        'schedule': crontab(hour=7, minute=30, day_of_week=1),
    },
}
