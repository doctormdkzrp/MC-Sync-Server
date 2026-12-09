@echo off
rem ============================================================
rem GTNH ServerSync - 启动前同步包装器
rem 由安装脚本放到 <实例>/.mcsync/，Prism 的「启动前命令」指向本文件。
rem %~dp0 是本文件所在目录，即 <实例>\.mcsync\
rem   agent jar = %~dp0..\gtnh-sync-agent.jar
rem   配置文件  = %~dp0agent-config.json
rem   实例目录  = %~dp0..
rem 参数经 %* 透传，手工排查时可以加 --no-gui / --dry-run。
rem 故意不用 start：必须同步执行，启动器要等它结束。
rem ============================================================
if not exist "%~dp0..\gtnh-sync-agent.jar" (
  echo [mcsync] agent jar not found, skip sync: %~dp0..\gtnh-sync-agent.jar 1>&2
  exit /b 0
)
java -jar "%~dp0..\gtnh-sync-agent.jar" sync --upload-pending --config "%~dp0agent-config.json" --instance "%~dp0.." %*
exit /b %ERRORLEVEL%
