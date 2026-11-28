def build_report(report_id):
    pass


from app.tasks import app


@app.task
def nightly_report():
    pass
