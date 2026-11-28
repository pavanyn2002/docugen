from flask import Blueprint

# The url_prefix here is replaced by the one given at registration.
bp = Blueprint('api', __name__, url_prefix='/ignored')

from app.api import users
