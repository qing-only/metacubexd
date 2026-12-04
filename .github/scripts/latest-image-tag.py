import json
import re
import sys
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import Request, urlopen


STABLE_TAG = re.compile(r"custom-v(\d+)\.(\d+)\.(\d+)-(\d+)")
NEXT_PAGE = re.compile(r'<([^>]+)>\s*;\s*rel="next"')


def latest_tag(repository):
    registry = "https://ghcr.io"
    query = urlencode({"scope": f"repository:{repository}:pull"})
    with urlopen(f"{registry}/token?{query}", timeout=20) as response:
        token = json.load(response)["token"]

    versions = []
    page = f"{registry}/v2/{repository}/tags/list?n=100"
    while page:
        if urlsplit(page).netloc != "ghcr.io" or urlsplit(page).scheme != "https":
            raise ValueError("Unexpected registry pagination URL")
        request = Request(page, headers={"Authorization": f"Bearer {token}"})
        with urlopen(request, timeout=20) as response:
            for tag in json.load(response).get("tags") or []:
                match = STABLE_TAG.fullmatch(tag)
                if match:
                    versions.append((tuple(map(int, match.groups())), tag))
            next_link = NEXT_PAGE.search(response.headers.get("Link", ""))
            page = urljoin(page, next_link[1]) if next_link else None

    return max(versions)[1] if versions else ""


if __name__ == "__main__":
    print(latest_tag(sys.argv[1]))
