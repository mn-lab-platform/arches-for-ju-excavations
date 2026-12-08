from django.shortcuts import redirect
from django.views.generic import View
from arches.app.models.system_settings import settings
from arches.app.utils.external_oauth_backend import (
    ExternalOauthAuthenticationBackend,
)

class ExternalOauth(View):
    def start(request):
        next = request.GET.get("next", settings.LOGIN_REDIRECT_URL)
        username = request.GET.get("username", None)

        authorization_url, state = (
            ExternalOauthAuthenticationBackend.get_authorization_url(request)
        )
        request.session["oauth_state"] = state
        request.session["next"] = next
        request.session["user"] = username
        return redirect(authorization_url)