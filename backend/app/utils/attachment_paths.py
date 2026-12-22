from pathlib import PurePosixPath

SANDBOX_ATTACHMENTS_DIR = ".agentrove-attachments"


def sandbox_attachment_path(file_path: str) -> str:
    # temp/<user_id>/attachments/<folder>/<name> is copied to the attachments
    # directory. Older rows and queued messages were copied to the workspace root.
    path = PurePosixPath(file_path)
    if path.parts[2:3] == ("attachments",):
        return f"{SANDBOX_ATTACHMENTS_DIR}/{path.name}"
    return path.name
