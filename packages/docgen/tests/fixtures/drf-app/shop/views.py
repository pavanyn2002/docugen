from rest_framework import generics, mixins, viewsets
from rest_framework.decorators import action, api_view, permission_classes
from rest_framework.permissions import AllowAny, IsAdminUser, IsAuthenticated
from rest_framework.views import APIView

from .base import ReadCreateViewSet
from thirdparty.views import AuditedViewSet


class ProductViewSet(viewsets.ModelViewSet):
    lookup_field = "slug"
    permission_classes = (IsAuthenticated,)

    @action(detail=True, methods=["post", "delete"], url_path="favorite")
    def favourite(self, request, slug=None):
        pass

    @action(detail=False)
    def featured(self, request):
        pass

    @action(
        detail=True,
        methods=["post"],
        permission_classes=[IsAdminUser],
    )
    def publish(self, request, slug=None):
        pass


class OrderViewSet(ReadCreateViewSet):
    def retrieve(self, request, pk=None):
        pass

    def update(self, request, pk=None):
        pass


class ReportViewSet(viewsets.ReadOnlyModelViewSet):
    pass


class AuditViewSet(AuditedViewSet):
    def list(self, request):
        pass


class HealthView(APIView):
    permission_classes = [AllowAny]

    def get(self, request):
        pass


class TagList(generics.ListCreateAPIView):
    permission_classes = (IsAuthenticated,)


@api_view(["GET"])
@permission_classes([IsAdminUser])
def ping(request):
    pass
