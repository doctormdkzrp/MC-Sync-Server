package com.superzanti.serversync.agent;

import java.nio.file.Path;

/**
 * 一轮同步的「准备工作」结果：实例目录、档案、HTTP 封装、清单、会话、状态文件。
 *
 * <p>准备阶段原来藏在 {@code SyncAgent.sync()} 里。mods 阻塞阶段要在后台线程之前跑，
 * 而且必须与后台同步用<b>同一份</b>清单与状态文件——否则启动时拉两次清单（白等一个来回），
 * 两边读到的 {@code state.json} 还可能不是同一份。所以抽成这一层，阻塞阶段与后台共用。</p>
 *
 * <p>{@link #failure} 非空表示准备阶段就失败了（配置错 / 实例目录不存在 / 服务端不可达），
 * 调用方直接把它当同步结果返回，不要再往下走。</p>
 */
public final class SyncPreparation {
    public Path instance;
    public String profile = "";
    public SyncHttp http;
    public Manifest manifest;
    public SyncSession session;
    public StateStore stateStore;
    public StateStore.State state;
    /** true = 全量校验（比 sha256）；false = 快速校验（只比大小）。 */
    public boolean full;
    public SyncResult failure;

    public boolean ok() {
        return failure == null;
    }
}
