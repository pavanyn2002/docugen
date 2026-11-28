from flask import Blueprint

bp = Blueprint('admin', __name__, url_prefix='/admin')
reports = Blueprint('reports', __name__, url_prefix='/reports')


@bp.route('/dashboard')
def dashboard():
    return 'dashboard'


@reports.get('/daily')
def daily():
    return 'daily'


bp.register_blueprint(reports)
