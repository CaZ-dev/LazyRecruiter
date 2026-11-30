from .config import Filters
from .models import Job


def matches(job: Job, f: Filters) -> bool:
    title = job.title.lower()
    location = job.location.lower()
    if f.include_keywords and not any(k in title for k in f.include_keywords):
        return False
    if any(k in title for k in f.exclude_keywords):
        return False
    if f.locations and not any(k in location for k in f.locations):
        return False
    return True
