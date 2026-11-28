from django.urls import include, path
from rest_framework.routers import DefaultRouter

from . import views
from .views import OrderViewSet, ReportViewSet

router = DefaultRouter()
router.register(r"products", views.ProductViewSet)
router.register("orders", OrderViewSet, basename="order")
router.register(r"reports", ReportViewSet)
router.register(r"audits", views.AuditViewSet)
router.register(r"ghosts", MissingViewSet)
router.register(PREFIX, OrderViewSet)
# router.register(r"hidden", views.ProductViewSet)

urlpatterns = [
    path("v1/", include(router.urls)),
    path("health/", views.HealthView.as_view()),
    path("tags/", views.TagList.as_view()),
    path("ping/", views.ping),
]
