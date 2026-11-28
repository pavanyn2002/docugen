from flask import request
from . import bp
from app.api.auth import token_auth

USERS_EXPORT = '/users/export'


@bp.route('/users/<int:id>', methods=['GET'])
@token_auth.login_required
def get_user(id):
    return {}


@bp.route(
    '/users',
    methods=[
        'GET',
        'POST',
    ],
)
def users():
    return {}


@bp.put('/users/<int:id>')
@token_auth.login_required
def update_user(id):
    return {}


@bp.delete("/users/<int:id>")
async def delete_user(id):
    return {}


@bp.route(USERS_EXPORT)
def export_users():
    return {}
