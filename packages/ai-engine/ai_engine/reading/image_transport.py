"""Validate browser wire input in the engine, after authenticated BFF streaming."""
from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field
from typing import Literal


class ImageBase(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    imageDataUrl: str = Field(min_length=1, max_length=8_400_000, pattern=r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$")
    alt: str = Field(default="", max_length=500)
    title: str = Field(default="技术文章配图", max_length=300)
    language: str = Field(default="zh-CN", max_length=20)


class ImageTurn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: Literal["user", "assistant"]
    content: str = Field(max_length=8000)


class ImageInput(ImageBase):
    retry: bool = False


class ImageAnswerInput(ImageBase):
    language: Literal["auto", "en", "zh-CN"] = "auto"
    webContext: str = Field(default="", max_length=8000)
    body: str = Field(default="", max_length=24000)
    prompt: str = Field(min_length=1, max_length=4000)
    history: list[ImageTurn] = Field(default_factory=list, max_length=12)
