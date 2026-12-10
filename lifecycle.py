"""优雅关闭与资源生命周期管理（画图无限画布 / 多媒体无限画布共用）。

背景：
    原程序只捕获 KeyboardInterrupt，且 serve_forever() 后没有 server_close()。
    点控制台 X / 任务管理器结束时，监听 socket 与后台线程都不做清理，
    导致下次启动出现「端口被占用」「资源被占用」。

设计：
    - SHUTDOWN 全局事件：所有长循环线程用它做退出信号，wait() 可被立即唤醒。
    - request_shutdown()：幂等触发；从独立线程唤醒 serve_forever（shutdown 不可与
      serve_forever 同线程调用，否则死锁）。
    - install_handlers()：注册 SIGTERM / SIGINT 与 Windows 控制台关闭事件。
    - register_cleanup() / cleanup_all()：LIFO 清理回调，单个异常隔离不影响其它。
    - close_server()：显式 server_close() 释放监听端口（关键）。

零第三方依赖，Python 3.10+。
"""
from __future__ import annotations

import ctypes
import os
import signal
import sys
import threading
from typing import Callable

# 全局关闭事件：置位后所有协作线程应尽快退出
SHUTDOWN = threading.Event()

_CLEANUPS: list[tuple[str, Callable[[], None]]] = []
_LOCK = threading.RLock()
_SERVER = None                 # 当前 HTTP server 实例
_HANDLERS_INSTALLED = False
_CONSOLE_HANDLER = None        # 保持 Win32 回调引用，防止被 GC 后崩溃


def register_cleanup(name: str, fn: Callable[[], None]) -> None:
    """注册一个清理回调（退出时按 LIFO 执行）。"""
    with _LOCK:
        _CLEANUPS.append((name, fn))


def attach_server(srv) -> None:
    """登记当前 HTTP server，供 close_server / request_shutdown 使用。"""
    global _SERVER
    with _LOCK:
        _SERVER = srv


def requested() -> bool:
    """是否正在关闭。"""
    return SHUTDOWN.is_set()


def set_closed() -> None:
    """仅置位关闭事件，不唤醒 server（用于主循环已退出的 finally 段）。"""
    SHUTDOWN.set()


def wait(timeout: float) -> bool:
    """可被关闭信号立即唤醒的等待。返回 True 表示应退出循环。"""
    return SHUTDOWN.wait(timeout)


def reset() -> None:
    """仅供测试/重初始化使用：复位关闭事件与已登记状态。"""
    SHUTDOWN.clear()
    with _LOCK:
        _SERVER = None
        _CLEANUPS.clear()


def _wake_server(srv) -> None:
    # shutdown() 阻塞至 serve_forever 退出后才返回，随后 close_server() 无并发冲突。
    # 全程毫秒级，远快于 Windows CTRL_CLOSE_EVENT 的 5 秒强杀宽限。
    try:
        srv.shutdown()          # 必须与 serve_forever 不同线程
    except Exception:
        pass
    try:
        srv.server_close()      # 唤醒后立即释放端口
    except Exception:
        pass


def request_shutdown(reason: str = "") -> None:
    """幂等触发关闭：置位事件 → 异步线程 shutdown() + server_close() 唤醒并释放端口。

    Windows 点控制台 X 触发 CTRL_CLOSE_EVENT 后，系统只给约 5 秒宽限就强杀进程。
    waker 线程全程毫秒级（shutdown 唤醒 → server_close 释放），主线程 finally 再做兜底。
    """
    if SHUTDOWN.is_set():
        return
    SHUTDOWN.set()
    print("[shutdown] 收到关闭信号" + ("：" + reason if reason else "") +
          "，正在释放资源…", flush=True)
    with _LOCK:
        srv = _SERVER
    if srv is not None:
        threading.Thread(target=_wake_server, args=(srv,), daemon=True,
                         name="shutdown-waker").start()


def close_server() -> bool:
    """关闭 HTTP 监听 socket，释放端口。返回是否成功。"""
    global _SERVER
    with _LOCK:
        srv = _SERVER
        _SERVER = None
    if srv is None:
        return False
    try:
        srv.server_close()
        return True
    except Exception as e:
        print("[shutdown] server_close 失败：%s" % e, flush=True)
        return False


def cleanup_all() -> list[str]:
    """按 LIFO 执行所有清理回调，返回成功执行的名字。单个异常被隔离。"""
    with _LOCK:
        items = list(reversed(_CLEANUPS))
        _CLEANUPS.clear()           # 执行后清空，保证重复调用幂等
    done: list[str] = []
    for name, fn in items:
        try:
            fn()
            done.append(name)
        except Exception as e:
            print("[shutdown] 清理「%s」失败：%s" % (name, e), flush=True)
    return done


def install_handlers() -> None:
    """注册 SIGTERM / SIGINT 与 Windows 控制台关闭事件（幂等）。"""
    global _HANDLERS_INSTALLED, _CONSOLE_HANDLER
    if _HANDLERS_INSTALLED:
        return
    _HANDLERS_INSTALLED = True

    def on_signal(signum, _frame):
        request_shutdown("signal %s" % signum)

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, on_signal)
        except Exception:
            pass    # 非主线程/不支持该信号时忽略

    if os.name == "nt":
        try:
            names = {0: "Ctrl+C", 1: "Ctrl+Break", 2: "窗口关闭",
                     5: "系统注销", 6: "系统关机"}
            @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_uint)
            def handler(ctrl_type):
                request_shutdown(names.get(ctrl_type, "控制台事件 %s" % ctrl_type))
                return True
            ctypes.windll.kernel32.SetConsoleCtrlHandler(handler, True)
            _CONSOLE_HANDLER = handler      # 保持引用
        except Exception:
            pass
