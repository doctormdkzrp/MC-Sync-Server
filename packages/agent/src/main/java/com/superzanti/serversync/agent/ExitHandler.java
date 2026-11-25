package com.superzanti.serversync.agent;

/**
 * 「真正退出进程」的唯一出口。
 *
 * <p>mods 阻塞阶段判定「删不掉的 mod 会让游戏崩」时要拦下启动，也就是主动 {@code System.exit(3)}。
 * 但如果退出调用散在业务逻辑里，这段逻辑就没法写单测（测试进程会被一起杀掉）。所以把
 * 「决定要不要退出」与「真正退出」拆开：业务代码只算退出码，最后通过这个接口落地，
 * 真实运行时注入 {@link System#exit(int)}，单测注入只记录退出码的实现。</p>
 */
public interface ExitHandler {
    void exit(int code);

    /** 真实运行时用的实现。 */
    static ExitHandler system() {
        return code -> System.exit(code);
    }
}
