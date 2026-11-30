from typing import Annotated, Literal

from pydantic import BaseModel, Field, FiniteFloat

Modifiers = Annotated[int, Field(ge=0, le=15)]
Ref = Annotated[str, Field(min_length=1, max_length=64)]
Url = Annotated[str, Field(min_length=1, max_length=8192)]


class NavigateAction(BaseModel):
    action: Literal["navigate"]
    url: Url


class PageAction(BaseModel):
    action: Literal["snapshot", "screenshot", "back"]


class ClickAction(BaseModel):
    action: Literal["click"]
    ref: Ref
    double: bool = False


class TypeAction(BaseModel):
    action: Literal["type"]
    ref: Ref
    text: str
    submit: bool = False


class PressKeyAction(BaseModel):
    action: Literal["press_key"]
    key: Annotated[str, Field(min_length=1, max_length=64)]


class ScrollAction(BaseModel):
    action: Literal["scroll"]
    dy: int


class SelectAction(BaseModel):
    action: Literal["select"]
    ref: Ref
    values: Annotated[list[str], Field(min_length=1)]


class TabNewAction(BaseModel):
    action: Literal["tab_new"]
    url: Url | None = None


class TabAction(BaseModel):
    action: Literal["tab_select", "tab_close"]
    tab: Annotated[str, Field(min_length=1)]


class DialogAction(BaseModel):
    action: Literal["dialog"]
    accept: bool
    text: str | None = None


class WaitForAction(BaseModel):
    action: Literal["wait_for"]
    text: str | None = None
    seconds: Annotated[float, Field(gt=0, le=30)] = 10.0


class ConsoleAction(BaseModel):
    action: Literal["console"]
    clear: bool = False


BrowserActionRequest = Annotated[
    NavigateAction
    | PageAction
    | ClickAction
    | TypeAction
    | PressKeyAction
    | ScrollAction
    | SelectAction
    | TabNewAction
    | TabAction
    | DialogAction
    | WaitForAction
    | ConsoleAction,
    Field(discriminator="action"),
]


class ViewMessage(BaseModel):
    type: Literal["view"]
    width: Annotated[int, Field(ge=1, le=10000)]
    height: Annotated[int, Field(ge=1, le=10000)]
    visible: bool


class FrameAckMessage(BaseModel):
    type: Literal["frame_ack"]


class MouseMessage(BaseModel):
    type: Literal["mouse"]
    action: Literal["move", "down", "up"]
    x: FiniteFloat
    y: FiniteFloat
    button: Literal["left", "middle", "right", "none"] = "none"
    clickCount: Annotated[int, Field(ge=0, le=3)] = 0
    modifiers: Modifiers = 0


class WheelMessage(BaseModel):
    type: Literal["wheel"]
    x: FiniteFloat
    y: FiniteFloat
    dx: FiniteFloat = 0.0
    dy: FiniteFloat = 0.0
    modifiers: Modifiers = 0


class KeyMessage(BaseModel):
    type: Literal["key"]
    action: Literal["down", "up"]
    key: Annotated[str, Field(max_length=64)]
    code: Annotated[str, Field(max_length=64)] = ""
    text: Annotated[str, Field(max_length=16)] = ""
    keyCode: Annotated[int, Field(ge=0, le=255)] = 0
    modifiers: Modifiers = 0


class TextMessage(BaseModel):
    type: Literal["text"]
    text: Annotated[str, Field(max_length=100_000)]


class NavigateMessage(BaseModel):
    type: Literal["navigate"]
    url: Url


class HistoryMessage(BaseModel):
    type: Literal["back", "forward", "reload"]


class TabMessage(BaseModel):
    type: Literal["tab_select", "tab_close"]
    tab: Annotated[str, Field(min_length=1, max_length=64)]


class TabNewMessage(BaseModel):
    type: Literal["tab_new"]


class DialogMessage(BaseModel):
    type: Literal["dialog"]
    accept: bool
    text: str | None = None


class ControlMessage(BaseModel):
    type: Literal["take_control", "release", "reset"]


BrowserClientMessage = Annotated[
    ViewMessage
    | FrameAckMessage
    | MouseMessage
    | WheelMessage
    | KeyMessage
    | TextMessage
    | NavigateMessage
    | HistoryMessage
    | TabMessage
    | TabNewMessage
    | DialogMessage
    | ControlMessage,
    Field(discriminator="type"),
]
