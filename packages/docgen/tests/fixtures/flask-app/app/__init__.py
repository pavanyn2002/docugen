from flask import Flask


def health():
    return 'ok'


def create_app():
    app = Flask(__name__)

    from app.main import bp as main_bp
    app.register_blueprint(main_bp)

    from app.api import bp as api_bp
    app.register_blueprint(api_bp, url_prefix='/api')

    from app.admin import bp as admin_bp
    app.register_blueprint(admin_bp)

    from app.plugins import load_plugin
    app.register_blueprint(load_plugin())

    app.add_url_rule('/health', view_func=health)

    return app
