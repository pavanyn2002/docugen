from redis import Redis
from rq import Queue
from rq.decorators import job

from app.reports import build_report

emails = Queue('emails', connection=Redis())


@job('low')
def resize_image(path):
    pass


def kick_off(name):
    emails.enqueue(build_report, 42)
    emails.enqueue('app.mailers.send_digest')
    emails.enqueue(f'app.tasks.{name}', 1)
