import gzip

from django.http import JsonResponse
from django.test import Client, override_settings
from django.urls import path

urlpatterns = [
    path("secrets/", lambda request: JsonResponse({"secrets": ["ph:v1:0a1b"] * 100}))
]


@override_settings(ROOT_URLCONF=__name__)
def test_answers_are_compressed_for_clients_that_ask():
    plain = Client().get("/secrets/")
    compressed = Client().get("/secrets/", headers={"Accept-Encoding": "gzip"})

    assert "Content-Encoding" not in plain.headers
    assert compressed.headers["Content-Encoding"] == "gzip"
    assert gzip.decompress(compressed.content) == plain.content
