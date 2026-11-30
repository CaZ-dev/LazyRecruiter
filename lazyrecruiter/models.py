from dataclasses import dataclass


@dataclass
class Job:
    source: str        # greenhouse | lever | ashby
    company: str       # board slug, e.g. "stripe"
    job_id: str        # id from the source, unique within source+company
    title: str
    location: str
    url: str
    posted_at: str | None  # ISO-8601 if the source gives one

    @property
    def uid(self) -> str:
        return f"{self.source}:{self.company}:{self.job_id}"
