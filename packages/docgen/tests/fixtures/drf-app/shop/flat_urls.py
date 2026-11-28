from rest_framework.routers import SimpleRouter

from .views import ReportViewSet

router = SimpleRouter(trailing_slash=False)
router.register(r"reports", ReportViewSet)

urlpatterns = router.urls
