"""Deterministic English messages for authentication and background tasks."""

from fastapi import HTTPException

from i18n_translate import has_cjk, resolve_lang


_MESSAGES_EN = {
    "未登录": "Sign in to continue.",
    "登录已过期": "Your session has expired. Sign in again.",
    "访客体验已过期": "Your guest session has expired.",
    "身份凭据类型不匹配": "The credential type does not match this session.",
    "管理员登录尝试过于频繁，请稍后再试": "Too many administrator login attempts. Please try again later.",
    "访客会话创建过于频繁，请稍后再试": "Too many guest sessions were created. Please try again later.",
    "本次访客体验的提问额度已用尽": "You have used all the questions available in this guest session.",
    "体验额度已用尽，请稍后再试": "The guest usage limit has been reached. Please try again later.",
    "任务队列已满": "The task queue is full. Please try again later.",
    "任务已停止": "The task was stopped.",
    "后台模型尚未配置": "The server-side model is not configured.",
    "本次分析已达时限，已保留部分回答": "The analysis timed out. The partial answer was saved.",
    "分析已达总时限，已保留部分回答": "The analysis timed out. The partial answer was saved.",
    "已停止": "Stopped.",
    "已停止，已保留部分回答": "Stopped. The partial answer was saved.",
    "模型流意外中断，已保留部分回答": "The model response was interrupted. The partial answer was saved.",
    "模型服务连接中断，已保留部分回答": "The model connection was interrupted. The partial answer was saved.",
    "服务中断，已保留收到的内容": "The service was interrupted. The received content was saved.",
    "asset 必须是 stock、index 或 global_index": "asset must be stock, index, or global_index.",
    "不支持的海外指数代码": "This global index code is unsupported.",
    "代码必须是 6 位数字": "The stock code must contain six digits.",
    "仅支持每日复盘中展示的大盘指数": "Only indices displayed in Daily Market Review are supported.",
    "period 不受支持": "This chart period is unsupported.",
    "adjust 必须是 qfq、hfq 或空字符串": "adjust must be qfq, hfq, or an empty string.",
    "scope 必须是 recent 或 full": "scope must be recent or full.",
    "完整历史仅支持日 K、周 K 和月 K": "Full history is available for daily, weekly, and monthly candlesticks.",
}


def request_lang(request):
    if request is None:
        return "zh"
    return getattr(request.state, "response_lang", None) or resolve_lang(request)


def english_message(message: str, fallback: str) -> str:
    return _MESSAGES_EN.get(message, fallback if has_cjk(message) else message)


class LocalizedHTTPException(HTTPException):
    """Carry a fixed English message alongside a legacy HTTP error."""

    def __init__(self, status_code: int, detail: str, english: str, headers=None):
        super().__init__(status_code, detail, headers)
        self.english = english
