from rest_framework import mixins, viewsets
from rest_framework.permissions import IsAuthenticated


class ReadCreateViewSet(mixins.ListModelMixin, mixins.CreateModelMixin, viewsets.GenericViewSet):
    permission_classes = [IsAuthenticated]
