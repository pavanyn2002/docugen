from django.urls import include, path

urlpatterns = [
    path("api/", include("shop.urls")),
    path("flat/", include("shop.flat_urls")),
]
