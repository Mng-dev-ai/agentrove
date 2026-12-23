from enum import Enum
from typing import Literal


class ErrorCode(str, Enum):
    UNKNOWN_ERROR = "UNKNOWN_ERROR"
    CHAT_NOT_FOUND = "CHAT_NOT_FOUND"
    CHAT_ACCESS_DENIED = "CHAT_ACCESS_DENIED"
    MESSAGE_NOT_FOUND = "MESSAGE_NOT_FOUND"
    USER_NOT_FOUND = "USER_NOT_FOUND"
    AUTH_INVALID_TOKEN = "AUTH_INVALID_TOKEN"
    SANDBOX_OPERATION_FAILED = "SANDBOX_OPERATION_FAILED"
    STORAGE_FILE_NOT_FOUND = "STORAGE_FILE_NOT_FOUND"
    AI_SERVICE_ERROR = "AI_SERVICE_ERROR"
    WORKSPACE_NOT_FOUND = "WORKSPACE_NOT_FOUND"
    AUTOMATION_NOT_FOUND = "AUTOMATION_NOT_FOUND"
    VALIDATION_ERROR = "VALIDATION_ERROR"
    GITHUB_TOKEN_INVALID = "GITHUB_TOKEN_INVALID"
    GITHUB_API_FAILED = "GITHUB_API_FAILED"
    CHANNEL_NOT_FOUND = "CHANNEL_NOT_FOUND"
    EMAIL_NOT_VERIFIED = "EMAIL_NOT_VERIFIED"
    MESSAGE_ID_IN_USE = "MESSAGE_ID_IN_USE"


class ServiceException(Exception):
    default_error_code = ErrorCode.UNKNOWN_ERROR
    default_status_code = 500

    def __init__(
        self,
        message: str,
        error_code: ErrorCode | None = None,
        details: dict[str, str] | None = None,
        status_code: int | None = None,
    ):
        super().__init__(message)
        self.message = message
        self.error_code = self.default_error_code if error_code is None else error_code
        self.details: dict[str, str] = details or {}
        self.status_code = (
            self.default_status_code if status_code is None else status_code
        )


class ChatException(ServiceException):
    default_error_code = ErrorCode.CHAT_NOT_FOUND
    default_status_code = 400


class MessageException(ServiceException):
    default_error_code = ErrorCode.MESSAGE_NOT_FOUND
    default_status_code = 400


class UserException(ServiceException):
    default_error_code = ErrorCode.USER_NOT_FOUND
    default_status_code = 400


class SandboxException(ServiceException):
    default_error_code = ErrorCode.SANDBOX_OPERATION_FAILED
    default_status_code = 400


class StorageException(ServiceException):
    default_error_code = ErrorCode.STORAGE_FILE_NOT_FOUND
    default_status_code = 400


class AgentException(ServiceException):
    default_error_code = ErrorCode.AI_SERVICE_ERROR
    default_status_code = 400


class AuthException(ServiceException):
    default_error_code = ErrorCode.AUTH_INVALID_TOKEN
    default_status_code = 401


class GitHubException(ServiceException):
    default_error_code = ErrorCode.GITHUB_API_FAILED
    default_status_code = 502


class AttachmentException(ServiceException):
    default_error_code = ErrorCode.STORAGE_FILE_NOT_FOUND
    default_status_code = 400


class WorkspaceException(ServiceException):
    default_error_code = ErrorCode.WORKSPACE_NOT_FOUND
    default_status_code = 400


class AutomationException(ServiceException):
    default_error_code = ErrorCode.AUTOMATION_NOT_FOUND
    default_status_code = 400


class ChannelException(ServiceException):
    default_error_code = ErrorCode.CHANNEL_NOT_FOUND
    default_status_code = 400


OutsideFileKind = Literal[
    "not_found", "denied", "not_regular", "too_large", "unsupported_container"
]


class OutsideFileError(Exception):
    def __init__(self, kind: OutsideFileKind) -> None:
        super().__init__(kind)
        self.kind = kind
