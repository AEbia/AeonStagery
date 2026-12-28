import { IconActivity, IconFolder, IconPlus, IconTarget, IconUsers } from '../../icons';
import { Tooltip } from '../../Tooltip';

export function HomeCommandRail({ activeTarget, busy = false, onGoHome, onCreate, onOpen, onCollaborate, onOpenPerformanceWorkbench, onStartTutorial }: {
  activeTarget?: 'create' | 'collaboration';
  busy?: boolean;
  onGoHome: () => void;
  onCreate: () => void;
  onOpen: () => void | Promise<void>;
  onCollaborate: () => void;
  onOpenPerformanceWorkbench?: () => void;
  onStartTutorial: () => void;
}) {
  const commands = [
    { title: '新建项目', description: '创建项目目录', icon: IconPlus, action: onCreate, target: 'create', style: 'primary' },
    { title: '打开项目', description: '选择项目目录或 project.json', icon: IconFolder, action: onOpen },
    { title: '协作', description: '主持或加入实时协作房间', icon: IconUsers, action: onCollaborate, target: 'collaboration' },
    ...(onOpenPerformanceWorkbench ? [{ title: 'Live2D 动作', description: '管理跨项目共享的 Live2D 动作包', icon: IconActivity, action: onOpenPerformanceWorkbench }] : []),
    { title: '开始教程', description: '跟着第一课完成一个镜头', icon: IconTarget, action: onStartTutorial, style: 'tutorial' },
  ];
  return <aside className="ph-command-rail" aria-label="制作命令">
    <button type="button" className="ph-brand" onClick={onGoHome} disabled={busy} aria-label="AeonStagery 首页">
      <img src={`${import.meta.env.BASE_URL}icon-64.png`} width={36} height={36} alt="" />
      <span><strong>AeonStagery</strong><span>电影化场景工作台</span></span>
    </button>
    <nav className="ph-commands" aria-label="主命令">
      {commands.map(({ title, description, icon: Icon, action, target, style }) =>
        <Tooltip key={title} content={description} placement="right">
          <button type="button" aria-label={title} aria-current={target && activeTarget === target ? 'page' : undefined} disabled={busy}
            className={`ph-command${style ? ` ph-command--${style}` : ''}`} onClick={() => { void action(); }}>
            <span className="ph-command__icon"><Icon width={20} height={20} /></span>
            <span className="ph-command__title">{title}</span>
          </button>
        </Tooltip>)}
    </nav>
  </aside>;
}
