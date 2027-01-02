/**
 * Built-in catalog of connector entries.
 *
 * Every entry uses OAuth 2.0 by default — Server-bridge flow with an `orkas://` deep-link
 * callback (see `oauth.ts` header). The catalog declares the provider id + default scopes;
 * the actual `client_id` / `client_secret` live on the Orkas Server and never touch the PC
 * binary.
 *
 * **About the access_token → MCP server hop**: each catalog entry pairs a `transport_template`
 * (the MCP server we spawn) with `oauth_env_key` (the env var name the server reads). At install
 * + every reconnect, the manager injects the *current* access_token into that env var before
 * spawning. Refresh is lazy — checked at boot / `connectors.refresh` / when the model's tool
 * call surfaces a 401.
 */
import { getRemoteConfigRevision, getServerConnectorCatalogConfig } from '../client_config';
import { COMPOSIO_COMMERCE_ENTRIES } from './catalog-commerce';
import { COMPOSIO_MANAGED_ENTRIES } from './catalog-managed';
import { DIRECT_COMMERCE_ENTRIES } from './catalog-direct-commerce';
import { DOMESTIC_COLLABORATION_ENTRIES } from './catalog-domestic';
import { GOOGLE_ENTRIES } from './catalog-google';
import { LOCAL_COMMERCE_ENTRIES } from './catalog-local-commerce';
import { REMOTE_COMMERCE_ENTRIES } from './catalog-remote-commerce';
import { JAPAN_COMMERCE_ENTRIES } from './catalog-japan-commerce';
import { OPENSEO_ENTRY } from './catalog-openseo';
import { OFFICIAL_API_ENTRIES } from './catalog-official-apis';
import type { CatalogEntry } from './types';

const GOOGLE_DRIVE_ICON_SVG = '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#1e88e5" d="M4.5 20.5h15L24 12.7h-15z"/><path fill="#fbc02d" d="M9 12.7h15L16.5 0h-15z"/><path fill="#43a047" d="M0 20.5h4.5L16.5 0H12z"/></svg>';
const MICROSOFT_ICON_SVG = '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#f25022" d="M1 1h10v10H1z"/><path fill="#7fba00" d="M13 1h10v10H13z"/><path fill="#00a4ef" d="M1 13h10v10H1z"/><path fill="#ffb900" d="M13 13h10v10H13z"/></svg>';
const ONEDRIVE_ICON_SVG = '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#0364b8" d="M9.5 8.2a6.1 6.1 0 0 1 11.4 2.6 4.8 4.8 0 0 1-1.7 9.3H8.1z"/><path fill="#0078d4" d="M9.5 8.2a7.1 7.1 0 0 0-7 6.1 3.7 3.7 0 0 0 1.2 7.2h4.4l11.1-11.4a6 6 0 0 0-9.7-1.9z"/><path fill="#1490df" d="M2.5 14.3A5.4 5.4 0 0 1 8 11.6l3.3 3.9-3.2 4.6H3.7a3.7 3.7 0 0 1-1.2-5.8z"/></svg>';

const COMPOSIO_METERING = {
  provider: 'composio' as const,
  credits_milli_per_call: 420,
};

function composioCatalogEntry(entry: Omit<CatalogEntry, 'auth_mode' | 'transport_template' | 'usage_metering'>): CatalogEntry {
  return {
    ...entry,
    requires_credits: true,
    auth_mode: 'composio',
    transport_template: null,
    usage_metering: COMPOSIO_METERING,
  };
}

export const CONNECTOR_CATALOG: CatalogEntry[] = [
  composioCatalogEntry({
    id: 'gdrive',
    display_name: 'Google Drive',
    icon_svg: GOOGLE_DRIVE_ICON_SVG,
    category: 'productivity',
    description_zh: '搜索、读取、创建和整理 Google Drive 文件。',
    description_en: 'Search, read, create, and organize Google Drive files.',
    description_es: "Busca, lee, crea y organiza archivos de Google Drive.",
    description_fr: "Recherchez, consultez, créez et organisez des fichiers Google Drive.",
    description_ko: "Google Drive 파일을 검색하고 읽고 만들고 정리합니다.",
    description_de: "Suchen, lesen, erstellen und organisieren Sie Google Drive-Dateien.",
    description_ru: "Ищите, читайте, создавайте и упорядочивайте файлы Google Drive.",
    description_it: "Cerca, leggi, crea e organizza file di Google Drive.",
    description_ja: "Google Drive のファイルを検索・読み取り・作成・整理します。",
    description_pt: "Pesquise, leia, crie e organize arquivos Google Drive.",
  }),
  composioCatalogEntry({
    id: 'outlook',
    display_name: 'Outlook',
    // Names the scope: this toolkit cannot read mail (Microsoft 365 Mail can), and
    // a bare "Outlook" card was staged and described as mail access.
    display_name_zh: 'Outlook 联系人与任务',
    display_name_en: 'Outlook Contacts & Tasks',
    icon_svg: MICROSOFT_ICON_SVG,
    category: 'communication',
    description_zh: '读取 Outlook 个人资料、联系人、邮箱设置和任务。',
    description_en: 'Read Outlook profile, contacts, mailbox settings, and tasks.',
    setup_scope_note: 'Cannot read email messages.',
    description_es: "Consulta el perfil, los contactos, la configuración del buzón y las tareas de Outlook.",
    description_fr: "Consultez le profil Outlook, les contacts, les paramètres de la boîte aux lettres et les tâches.",
    description_ko: "Outlook 프로필, 연락처, 사서함 설정, 작업을 읽습니다.",
    description_de: "Lesen Sie Outlook-Profil, Kontakte, Postfacheinstellungen und Aufgaben.",
    description_ru: "Читайте профиль Outlook, контакты, настройки почтового ящика и задачи.",
    description_it: "Leggi il profilo, i contatti, le impostazioni della casella di posta e le attività di Outlook.",
    description_ja: "Outlook のプロフィール、連絡先、メールボックス設定、タスクを読み取ります。",
    description_pt: "Leia perfil, contatos, configurações de caixa de correio e tarefas do Outlook.",
  }),
  composioCatalogEntry({
    id: 'm365-mail',
    display_name: 'Microsoft 365 Mail',
    // The general `outlook` entry cannot read mail; mail-capable Outlook access is this toolkit.
    search_aliases: ['Outlook', 'Outlook 邮箱'],
    icon_svg: MICROSOFT_ICON_SVG,
    category: 'communication',
    description_zh: '搜索、读取、撰写和发送 Microsoft 365 邮件。',
    description_en: 'Search, read, draft, and send Microsoft 365 mail.',
    description_es: "Busca, lee, redacta y envía correos de Microsoft 365.",
    description_fr: "Recherchez, lisez, rédigez et envoyez des e-mails Microsoft 365.",
    description_ko: "Microsoft 365 메일을 검색하고 읽고 초안을 작성하고 보냅니다.",
    description_de: "Suchen, lesen, entwerfen und senden Sie Microsoft 365-E-Mails.",
    description_ru: "Ищите и читайте письма Microsoft 365, создавайте черновики и отправляйте письма.",
    description_it: "Cerca, leggi, prepara bozze e invia email di Microsoft 365.",
    description_ja: "Microsoft 365 のメールを検索・読み取り・下書き・送信します。",
    description_pt: "Pesquise, leia, redija e envie e-mails Microsoft 365.",
  }),
  composioCatalogEntry({
    id: 'm365-calendar',
    display_name: 'Microsoft 365 Calendar',
    icon_svg: MICROSOFT_ICON_SVG,
    category: 'productivity',
    description_zh: '查看、创建和更新 Microsoft 365 日历事件。',
    description_en: 'View, create, and update Microsoft 365 calendar events.',
    description_es: "Consulta, crea y actualiza eventos del calendario de Microsoft 365.",
    description_fr: "Consultez, créez et mettez à jour les événements du calendrier Microsoft 365.",
    description_ko: "Microsoft 365 캘린더 일정을 조회하고 만들고 업데이트합니다.",
    description_de: "Sehen Sie Microsoft 365-Kalendertermine ein, erstellen und aktualisieren Sie sie.",
    description_ru: "Просматривайте, создавайте и обновляйте события календаря Microsoft 365.",
    description_it: "Visualizza, crea e aggiorna eventi del calendario di Microsoft 365.",
    description_ja: "Microsoft 365 のカレンダー予定を表示・作成・更新します。",
    description_pt: "Consulte, crie e atualize eventos de calendário Microsoft 365.",
  }),
  composioCatalogEntry({
    id: 'onedrive',
    display_name: 'OneDrive',
    icon_svg: ONEDRIVE_ICON_SVG,
    category: 'productivity',
    description_zh: '搜索、读取、上传和更新 OneDrive 文件。',
    description_en: 'Search, read, upload, and update OneDrive files.',
    description_es: "Busca, lee, carga y actualiza archivos de OneDrive.",
    description_fr: "Recherchez, consultez, importez et mettez à jour des fichiers OneDrive.",
    description_ko: "OneDrive 파일을 검색하고 읽고 업로드하고 업데이트합니다.",
    description_de: "Suchen, lesen und aktualisieren Sie OneDrive-Dateien und laden Sie sie hoch.",
    description_ru: "Ищите, читайте, загружайте и обновляйте файлы OneDrive.",
    description_it: "Cerca, leggi, carica e aggiorna file di OneDrive.",
    description_ja: "OneDrive のファイルを検索・読み取り・アップロード・更新します。",
    description_pt: "Pesquise, leia, envie e atualize arquivos OneDrive.",
  }),
  ...COMPOSIO_COMMERCE_ENTRIES,
  ...COMPOSIO_MANAGED_ENTRIES,
  ...DIRECT_COMMERCE_ENTRIES,
  ...REMOTE_COMMERCE_ENTRIES,
  ...JAPAN_COMMERCE_ENTRIES,
  ...LOCAL_COMMERCE_ENTRIES,
  ...DOMESTIC_COLLABORATION_ENTRIES,
  ...OFFICIAL_API_ENTRIES,
  {
    id: 'github',
    display_name: 'GitHub',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#181717" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>',
    category: 'developer',
    description_zh: '查找和管理代码仓库、Issue、PR、文件与代码。',
    description_en: 'Find and manage repositories, issues, PRs, files, and code.',
    description_es: "Busca y administra repositorios, incidencias, solicitudes de incorporación de cambios, archivos y código.",
    description_fr: "Recherchez et gérez des dépôts, des tickets, des PR, des fichiers et du code.",
    description_ko: "저장소, 이슈, PR, 파일, 코드를 찾고 관리합니다.",
    description_de: "Suchen und verwalten Sie Repositorys, Issues, PRs, Dateien und Code.",
    description_ru: "Находите репозитории, задачи, PR, файлы и код и управляйте ими.",
    description_it: "Trova e gestisci repository, segnalazioni, richieste di pull, file e codice.",
    description_ja: "リポジトリ、Issue、PR、ファイル、コードを検索・管理します。",
    description_pt: "Encontre e gerencie repositórios, issues, PRs, arquivos e código.",
    auth_mode: 'server_bridge',
    oauth: { provider_id: 'github' },
    // Remote MCP via GitHub's hosted Streamable HTTP endpoint. We pass the user-to-server OAuth
    // token (ghu_*) as `Authorization: Bearer <token>` — `apply-template.ts::applyTemplate`
    // builds that header from `grant.token_type + grant.access_token`. Zero local install /
    // no MCP-server subprocess.
    transport_template: {
      kind: 'streamable-http',
      url: 'https://api.githubcopilot.com/mcp/',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'notion',
    display_name: 'Notion',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#000" d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z"/></svg>',
    category: 'productivity',
    description_zh: '查找、阅读和更新 Notion 页面、数据库与内容块。',
    description_en: 'Find, read, and update Notion pages, databases, and blocks.',
    description_es: "Busca, lee y actualiza páginas, bases de datos y bloques de Notion.",
    description_fr: "Recherchez, consultez et mettez à jour les pages, les bases de données et les blocs Notion.",
    description_ko: "Notion 페이지, 데이터베이스, 블록을 찾고 읽고 업데이트합니다.",
    description_de: "Suchen, lesen und aktualisieren Sie Notion-Seiten, Datenbanken und Blöcke.",
    description_ru: "Находите, читайте и обновляйте страницы, базы данных и блоки Notion.",
    description_it: "Trova, leggi e aggiorna pagine, database e blocchi di Notion.",
    description_ja: "Notion のページ、データベース、ブロックを検索・読み取り・更新します。",
    description_pt: "Encontre, leia e atualize páginas, bancos de dados e blocos Notion.",
    // DCR — Notion hosts an MCP-spec OAuth authorization server. No Orkas-side pre-registered
    // integration; PC self-registers at first connect via RFC 7591. See features/connectors/
    // oauth-dcr.ts. Server's only role is the HTTPS callback intermediate (no Notion-specific
    // code on Server).
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.notion.com/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'linear',
    display_name: 'Linear',
    icon_svg: '<svg fill="#5E6AD2" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z"/></svg>',
    category: 'productivity',
    description_zh: '查找、创建和更新 Linear Issue、项目、周期与评论。',
    description_en: 'Find, create, and update Linear issues, projects, cycles, and comments.',
    description_es: "Busca, crea y actualiza incidencias, proyectos, ciclos y comentarios de Linear.",
    description_fr: "Recherchez, créez et mettez à jour les tickets, les projets, les cycles et les commentaires Linear.",
    description_ko: "Linear 이슈, 프로젝트, 사이클, 댓글을 찾고 만들고 업데이트합니다.",
    description_de: "Suchen, erstellen und aktualisieren Sie Linear-Issues, Projekte, Zyklen und Kommentare.",
    description_ru: "Находите, создавайте и обновляйте задачи, проекты, циклы и комментарии Linear.",
    description_it: "Trova, crea e aggiorna segnalazioni, progetti, cicli e commenti di Linear.",
    description_ja: "Linear の Issue、プロジェクト、サイクル、コメントを検索・作成・更新します。",
    description_pt: "Encontre, crie e atualize issues, projetos, ciclos e comentários Linear.",
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.linear.app/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'atlassian',
    display_name: 'Atlassian',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#2684FF" d="M7.65 11.62c-.2-.22-.54-.21-.72.03L.2 20.12a.52.52 0 0 0 .41.84h9.36c.18 0 .34-.09.43-.24 2.02-3.5.82-6.88-2.75-9.1z"/><path fill="#0052CC" d="M12.6 3.24c-3.77 5.96-3.52 12.55.2 17.48.1.13.25.2.41.2h9.18c.42 0 .67-.47.43-.82L13.48 3.22a.52.52 0 0 0-.88.02z"/></svg>',
    category: 'productivity',
    description_zh: '连接 Jira、Confluence 等 Atlassian 工作数据，搜索、读取并更新 issue、页面与项目上下文。',
    description_en: 'Connect Jira, Confluence, and other Atlassian work data to search, read, and update issues, pages, and project context.',
    description_es: "Conecta Jira, Confluence y otros datos de trabajo de Atlassian para buscar, leer y actualizar incidencias, páginas y contexto de proyectos.",
    description_fr: "Connectez Jira, Confluence et d’autres données de travail Atlassian pour rechercher, consulter et mettre à jour les tickets, les pages et le contexte des projets.",
    description_ko: "Jira, Confluence 및 기타 Atlassian 업무 데이터를 연결해 이슈, 페이지, 프로젝트 맥락을 검색하고 읽고 업데이트합니다.",
    description_de: "Verbinden Sie Jira, Confluence und andere Atlassian-Arbeitsdaten, um Issues, Seiten und Projektkontext zu suchen, zu lesen und zu aktualisieren.",
    description_ru: "Подключите Jira, Confluence и другие рабочие данные Atlassian для поиска, чтения и обновления задач, страниц и контекста проектов.",
    description_it: "Collega Jira, Confluence e altri dati di lavoro di Atlassian per cercare, leggere e aggiornare segnalazioni, pagine e informazioni di contesto dei progetti.",
    description_ja: "Jira、Confluence などの Atlassian 業務データに接続し、課題、ページ、プロジェクト情報を検索・読み取り・更新します。",
    description_pt: "Conecte dados de trabalho Jira, Confluence e outros produtos Atlassian para pesquisar, ler e atualizar issues, páginas e contexto de projetos.",
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.atlassian.com/v1/mcp/authv2',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'airtable',
    display_name: 'Airtable',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#FCB400" d="M10.94 3.16 2.7 6.57c-.46.19-.46.84 0 1.03l8.27 3.42c.66.27 1.4.27 2.06 0L21.3 7.6c.46-.19.46-.84 0-1.03l-8.24-3.41a2.78 2.78 0 0 0-2.12 0z"/><path fill="#18BFFF" d="M12.56 12.86v7.55c0 .36.36.6.69.46l9.22-3.58c.2-.08.33-.27.33-.48V9.27c0-.36-.36-.6-.69-.46l-9.22 3.58a.5.5 0 0 0-.33.47z"/><path fill="#F82B60" d="m10.75 13.25-2.73 1.32-.28.14-5.78 2.78a.5.5 0 0 1-.72-.45V9.31c0-.37.38-.61.71-.45l8.8 4.17c.2.1.2.32 0 .22z"/></svg>',
    category: 'data',
    description_zh: '查询和更新 Airtable bases、tables、records 与评论。',
    description_en: 'Query and update Airtable bases, tables, records, and comments.',
    description_es: "Consulta y actualiza bases, tablas, registros y comentarios de Airtable.",
    description_fr: "Interrogez et mettez à jour les bases, les tables, les enregistrements et les commentaires Airtable.",
    description_ko: "Airtable 베이스, 테이블, 레코드, 댓글을 조회하고 업데이트합니다.",
    description_de: "Fragen Sie Airtable-Bases, Tabellen, Datensätze und Kommentare ab und aktualisieren Sie sie.",
    description_ru: "Запрашивайте и обновляйте базы, таблицы, записи и комментарии Airtable.",
    description_it: "Consulta e aggiorna basi, tabelle, record e commenti di Airtable.",
    description_ja: "Airtable のベース、テーブル、レコード、コメントを検索・更新します。",
    description_pt: "Consulte e atualize bases, tabelas, registros e comentários Airtable.",
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.airtable.com/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'gitlab',
    display_name: 'GitLab',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#E24329" d="m12 22 4.42-13.6H7.58z"/><path fill="#FC6D26" d="M12 22 7.58 8.4H1.39zM12 22l10.61-13.6h-6.19z"/><path fill="#FCA326" d="M1.39 8.4.04 12.56c-.12.38.01.8.33 1.04L12 22zM22.61 8.4l1.35 4.16c.12.38-.01.8-.33 1.04L12 22z"/><path fill="#E24329" d="M7.58 8.4 9.48 2.55c.1-.31.54-.31.64 0L12 8.4zM16.42 8.4l-1.9-5.85c-.1-.31-.54-.31-.64 0L12 8.4z"/></svg>',
    category: 'developer',
    description_zh: '连接 GitLab.com 项目、Issue、Merge Request、Pipeline 与代码上下文。',
    description_en: 'Connect GitLab.com projects, issues, merge requests, pipelines, and code context.',
    description_es: "Conecta proyectos, incidencias, solicitudes de fusión, canalizaciones y contexto de código de GitLab.com.",
    description_fr: "Connectez les projets, les tickets, les demandes de fusion, les pipelines et le contexte de code GitLab.com.",
    description_ko: "GitLab.com 프로젝트, 이슈, 병합 요청, 파이프라인, 코드 맥락을 연결합니다.",
    description_de: "Verbinden Sie GitLab.com-Projekte, Issues, Merge Requests, Pipelines und Codekontext.",
    description_ru: "Подключите проекты, задачи, запросы на слияние, конвейеры и контекст кода GitLab.com.",
    description_it: "Collega progetti, segnalazioni, richieste di merge, pipeline e informazioni di contesto del codice di GitLab.com.",
    description_ja: "GitLab.com のプロジェクト、Issue、マージリクエスト、パイプライン、コード情報に接続します。",
    description_pt: "Conecte projetos, issues, merge requests, pipelines e contexto de código do GitLab.com.",
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://gitlab.com/api/v4/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'sentry',
    display_name: 'Sentry',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#362D59" d="M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z"/></svg>',
    category: 'developer',
    description_zh: '查询 Sentry 组织、项目、错误事件与调试上下文，并执行受控修复工作流。',
    description_en: 'Query Sentry organizations, projects, issues, and debugging context, with controlled remediation workflows.',
    description_es: "Consulta organizaciones, proyectos, incidencias y contexto de depuración de Sentry, con flujos de trabajo de corrección controlados.",
    description_fr: "Interrogez les organisations, les projets, les tickets et le contexte de débogage Sentry, avec des processus de correction contrôlés.",
    description_ko: "Sentry 조직, 프로젝트, 이슈, 디버깅 맥락을 조회하고 통제된 문제 해결 워크플로를 사용합니다.",
    description_de: "Fragen Sie Sentry-Organisationen, Projekte, Issues und Debugging-Kontext ab, mit kontrollierten Abläufen zur Fehlerbehebung.",
    description_ru: "Запрашивайте организации, проекты, проблемы и контекст отладки Sentry с контролируемыми процессами устранения проблем.",
    description_it: "Consulta organizzazioni, progetti, segnalazioni e informazioni di contesto per il debug di Sentry, con flussi di lavoro controllati per la risoluzione dei problemi.",
    description_ja: "Sentry の組織、プロジェクト、Issue、デバッグ情報を検索し、制御された修復ワークフローを利用します。",
    description_pt: "Consulte organizações, projetos, issues e contexto de depuração Sentry com fluxos controlados de correção.",
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.sentry.dev/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'cloudflare',
    display_name: 'Cloudflare',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#F38020" d="M16.6 13.05a3.14 3.14 0 0 0-3.02-4.03c-.17 0-.35.02-.52.05a4.98 4.98 0 0 0-9.34 2.39c0 .28.02.55.07.82A3.71 3.71 0 0 0 4.5 19h11.64a3.05 3.05 0 0 0 .46-5.95z"/><path fill="#F6821F" d="M18.34 19H20a3 3 0 0 0 .5-5.95 3.78 3.78 0 0 0-4.1-4.86 4.42 4.42 0 0 1 2.14 5.66A3.06 3.06 0 0 1 18.34 19z"/><path fill="#fff" opacity=".86" d="M6.1 15.8h9.93c.44 0 .83-.29.95-.72.15-.56-.27-1.11-.85-1.11h-2.42l-.12-.49a2.37 2.37 0 0 0-4.56-.22l-.17.48h-2.6c-.57 0-1.04.46-1.04 1.03 0 .57.31 1.03.88 1.03z"/></svg>',
    category: 'developer',
    description_zh: '连接 Cloudflare API MCP，管理 DNS、Workers、Zero Trust、WAF、账号资源与平台上下文。',
    description_en: 'Connect Cloudflare API MCP for DNS, Workers, Zero Trust, WAF, account resources, and platform context.',
    description_es: "Conecta Cloudflare API MCP para DNS, Workers, Zero Trust, WAF, recursos de la cuenta y contexto de la plataforma.",
    description_fr: "Connectez Cloudflare API MCP pour DNS, Workers, Zero Trust, WAF, les ressources du compte et le contexte de la plateforme.",
    description_ko: "DNS, Workers, Zero Trust, WAF, 계정 리소스, 플랫폼 맥락을 위해 Cloudflare API MCP를 연결합니다.",
    description_de: "Verbinden Sie Cloudflare API MCP für DNS, Workers, Zero Trust, WAF, Kontoressourcen und Plattformkontext.",
    description_ru: "Подключите Cloudflare API MCP для DNS, Workers, Zero Trust, WAF, ресурсов аккаунта и контекста платформы.",
    description_it: "Collega Cloudflare API MCP per DNS, Workers, Zero Trust, WAF, risorse dell'account e informazioni di contesto della piattaforma.",
    description_ja: "Cloudflare API MCP に接続し、DNS、Workers、Zero Trust、WAF、アカウントリソース、プラットフォーム情報を扱います。",
    description_pt: "Conecte o Cloudflare API MCP para DNS, Workers, Zero Trust, WAF, recursos da conta e contexto da plataforma.",
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.cloudflare.com/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'stripe',
    display_name: 'Stripe',
    icon_svg: '<svg fill="#635BFF" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M13.976 9.15c-2.172-.806-3.356-1.426-3.356-2.409c0-.831.683-1.305 1.901-1.305c2.227 0 4.515.858 6.09 1.631l.89-5.494C18.252.975 15.697 0 12.165 0C9.667 0 7.589.654 6.104 1.872C4.56 3.147 3.757 4.992 3.757 7.218c0 4.039 2.467 5.76 6.476 7.219c2.585.92 3.445 1.574 3.445 2.583c0 .98-.84 1.545-2.354 1.545c-1.875 0-4.965-.921-6.99-2.109l-.9 5.555C5.175 22.99 8.385 24 11.714 24c2.641 0 4.843-.624 6.328-1.813c1.664-1.305 2.525-3.236 2.525-5.732c0-4.128-2.524-5.851-6.594-7.305h.003z"/></svg>',
    category: 'developer',
    description_zh: '查询和操作 Stripe 支付、客户、订阅、发票与开发者上下文。',
    description_en: 'Query and operate on Stripe payments, customers, subscriptions, invoices, and developer context.',
    description_es: "Consulta y realiza operaciones sobre pagos, clientes, suscripciones, facturas y contexto de desarrollo de Stripe.",
    description_fr: "Interrogez les paiements, les clients, les abonnements, les factures et le contexte développeur Stripe, et effectuez des opérations sur ces éléments.",
    description_ko: "Stripe 결제, 고객, 구독, 청구서, 개발자 맥락을 조회하고 관련 작업을 수행합니다.",
    description_de: "Fragen Sie Stripe-Zahlungen, Kunden, Abonnements, Rechnungen und Entwicklerkontext ab und führen Sie Vorgänge damit aus.",
    description_ru: "Запрашивайте и обрабатывайте платежи, клиентов, подписки, счета и контекст разработчика Stripe.",
    description_it: "Consulta e gestisci pagamenti, clienti, abbonamenti, fatture e informazioni di contesto per gli sviluppatori di Stripe.",
    description_ja: "Stripe の支払、顧客、サブスクリプション、請求書、開発者情報を検索・操作します。",
    description_pt: "Consulte e opere pagamentos, clientes, assinaturas, faturas e contexto de desenvolvimento Stripe.",
    auth_mode: 'mcp_dcr',
    // Stripe's MCP endpoint is the host root. Its PRM points at access.stripe.com, while
    // authorization-server metadata is also published on the MCP host; oauth-dcr.ts handles
    // that fallback.
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.stripe.com',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'supabase',
    display_name: 'Supabase',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#3ECF8E" d="M13.4 21.7c-.8 1-2.4.4-2.4-.9v-7.4H5.7c-1 0-1.6-1.2-1-2L10.6 2c.8-1.2 2.6-.6 2.6.8v7.8h5.1c1 0 1.6 1.2 1 2z"/><path fill="#1F8A5F" d="M13.2 10.6V2.8c0-1.4-1.8-2-2.6-.8L4.7 11.4c-.6.8 0 2 1 2H11z"/></svg>',
    category: 'developer',
    description_zh: '连接 Supabase 项目、数据库、Edge Functions、Storage 与平台上下文。',
    description_en: 'Connect Supabase projects, databases, Edge Functions, Storage, and platform context.',
    description_es: "Conecta proyectos, bases de datos, Edge Functions, Storage y contexto de la plataforma de Supabase.",
    description_fr: "Connectez les projets, les bases de données, Edge Functions, Storage et le contexte de la plateforme Supabase.",
    description_ko: "Supabase 프로젝트, 데이터베이스, Edge Functions, Storage, 플랫폼 맥락을 연결합니다.",
    description_de: "Verbinden Sie Supabase-Projekte, Datenbanken, Edge Functions, Storage und Plattformkontext.",
    description_ru: "Подключите проекты, базы данных, Edge Functions, Storage и контекст платформы Supabase.",
    description_it: "Collega progetti, database, Edge Functions, Storage e informazioni di contesto della piattaforma Supabase.",
    description_ja: "Supabase のプロジェクト、データベース、Edge Functions、Storage、プラットフォーム情報に接続します。",
    description_pt: "Conecte projetos, bancos de dados, Edge Functions, Storage e contexto da plataforma Supabase.",
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.supabase.com/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'claude-mem',
    display_name: 'Claude-Mem',
    icon_svg: '<svg viewBox="0 0 1167 1116" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg"><g transform="translate(0.000000,1116.000000) scale(0.100000,-0.100000)" fill="#D86441"><path d="M4530 11145 c-36 -7 -84 -14 -108 -14 -51 -1 -114 -16 -312 -75 -143 -43 -191 -61 -269 -102 -146 -79 -188 -111 -216 -167 -30 -60 -31 -79 -6 -132 35 -77 200 -137 411 -149 52 -3 121 -10 153 -16 31 -5 83 -15 115 -21 264 -48 384 -119 530 -311 60 -78 152 -307 163 -402 4 -39 12 -91 18 -116 5 -25 17 -85 26 -135 9 -49 23 -121 31 -160 19 -90 24 -449 7 -485 -6 -14 -23 -38 -36 -55 -24 -28 -30 -30 -94 -30 -61 0 -75 4 -112 30 -73 50 -126 138 -264 435 -143 309 -257 516 -400 729 -121 181 -475 478 -622 521 -161 47 -189 51 -316 47 -208 -6 -320 -34 -504 -122 -171 -83 -297 -157 -465 -277 -70 -49 -232 -192 -338 -298 -177 -175 -318 -354 -389 -492 -31 -62 -37 -83 -37 -138 0 -53 5 -75 29 -118 37 -69 59 -85 153 -116 56 -19 98 -26 155 -26 74 0 261 -26 372 -51 127 -29 389 -149 475 -218 19 -15 49 -35 65 -44 34 -17 180 -132 298 -235 129 -112 419 -416 604 -635 212 -251 274 -326 410 -497 132 -166 164 -206 227 -278 26 -32 71 -91 99 -132 28 -41 69 -95 92 -120 45 -49 105 -140 105 -158 0 -7 -7 -12 -17 -12 -25 0 -210 92 -325 161 -56 34 -115 67 -132 75 -30 12 -151 88 -246 154 -25 17 -70 46 -100 64 -122 73 -199 121 -290 181 -52 34 -132 85 -176 113 -45 28 -113 75 -151 104 -256 195 -479 378 -627 516 -54 51 -133 120 -174 155 -41 34 -100 85 -132 112 -88 77 -238 181 -325 227 -166 87 -255 111 -425 112 -167 1 -221 -11 -370 -82 -114 -54 -116 -56 -260 -202 -80 -81 -173 -185 -206 -231 -101 -138 -214 -395 -214 -488 -1 -25 -7 -75 -15 -111 -8 -36 -14 -86 -15 -111 -1 -120 -63 -344 -136 -489 -29 -58 -58 -125 -63 -150 -40 -179 -36 -312 10 -364 31 -36 105 -76 140 -76 25 0 153 41 192 61 64 34 172 127 212 184 76 106 155 304 189 475 8 41 20 100 26 130 7 30 18 82 25 115 63 298 166 468 331 550 98 48 139 58 244 59 82 1 89 -1 185 -48 55 -27 116 -61 135 -76 19 -15 53 -37 75 -49 22 -12 81 -50 130 -86 50 -35 127 -88 173 -116 46 -29 102 -69 125 -89 23 -21 89 -68 147 -106 58 -37 148 -99 200 -138 102 -75 274 -186 460 -297 144 -86 221 -134 369 -230 64 -41 150 -95 191 -119 41 -24 109 -67 150 -95 41 -28 118 -77 170 -108 208 -123 334 -226 316 -256 -11 -18 -138 -13 -228 9 -46 11 -102 20 -125 20 -46 0 -61 3 -263 51 -343 81 -483 136 -1003 393 -194 95 -379 185 -412 200 -33 14 -73 34 -90 42 -16 9 -50 22 -75 29 -25 7 -78 23 -119 34 -289 84 -534 48 -715 -105 -78 -66 -132 -133 -274 -339 -111 -160 -252 -308 -377 -396 -76 -54 -196 -119 -350 -190 -237 -109 -339 -299 -338 -629 0 -242 48 -409 128 -447 55 -26 75 -13 177 116 133 169 337 351 476 426 126 67 344 250 552 462 170 173 228 221 346 289 130 74 183 86 364 86 167 0 216 -9 344 -66 32 -14 66 -26 76 -26 10 0 44 -12 76 -26 54 -24 169 -67 393 -145 114 -40 332 -99 406 -109 33 -5 94 -20 135 -33 41 -14 127 -35 190 -47 63 -12 140 -28 170 -35 30 -8 91 -21 135 -30 44 -9 105 -23 136 -31 30 -8 68 -14 83 -14 40 0 177 -51 184 -68 7 -19 -45 -63 -113 -97 -108 -53 -477 -126 -745 -146 -80 -6 -415 -14 -745 -19 -543 -7 -609 -10 -695 -28 -123 -26 -197 -46 -240 -66 -19 -8 -66 -27 -105 -42 -149 -58 -383 -190 -580 -328 -11 -7 -54 -35 -95 -62 -124 -80 -208 -150 -355 -298 -96 -97 -151 -161 -175 -204 -19 -35 -54 -93 -78 -130 -24 -38 -42 -78 -42 -94 0 -16 -7 -45 -15 -65 -8 -19 -15 -50 -15 -69 0 -18 -7 -59 -15 -91 -9 -34 -15 -101 -15 -165 0 -74 5 -120 15 -145 8 -19 15 -45 15 -58 0 -25 32 -150 54 -211 15 -41 56 -127 113 -235 59 -113 225 -295 308 -338 56 -30 119 -28 149 4 38 40 39 90 11 325 -33 282 -35 352 -15 510 24 192 33 222 118 389 58 117 79 147 157 231 112 121 226 221 285 250 25 12 60 33 78 47 18 13 56 35 85 48 28 12 106 48 171 79 66 31 151 67 190 80 133 44 386 96 469 96 28 0 69 5 89 10 20 6 86 15 145 20 59 5 151 14 203 19 52 6 165 17 250 26 85 8 191 20 235 25 44 5 130 12 190 15 61 4 144 13 185 20 41 8 122 17 180 20 58 4 147 13 197 21 105 16 251 18 273 4 13 -8 12 -13 -6 -37 -48 -66 -327 -275 -494 -370 -366 -210 -582 -300 -985 -408 -27 -8 -93 -25 -145 -40 -52 -14 -135 -36 -185 -50 -164 -43 -286 -93 -445 -182 -113 -63 -180 -115 -265 -204 -123 -129 -150 -175 -287 -489 -28 -63 -66 -145 -84 -182 -36 -72 -43 -90 -96 -243 -63 -181 -83 -292 -79 -440 1 -50 -2 -119 -8 -153 -7 -47 -7 -72 3 -104 8 -24 23 -72 34 -108 28 -88 95 -215 162 -303 91 -120 325 -338 520 -485 168 -127 410 -248 548 -273 169 -32 376 42 508 183 45 48 144 196 144 216 0 9 13 42 30 74 16 31 41 98 54 150 47 180 107 328 194 482 76 134 94 158 186 247 55 55 146 132 200 172 55 39 134 104 176 142 42 39 113 92 156 120 43 27 102 70 129 96 28 25 82 71 120 101 39 31 86 73 107 94 90 95 270 353 346 496 23 42 54 98 69 125 31 52 83 158 133 268 132 288 215 435 245 435 32 0 35 -74 35 -1002 0 -510 5 -1016 10 -1125 6 -109 15 -355 20 -548 9 -347 18 -457 46 -567 8 -32 14 -71 14 -88 0 -37 86 -262 132 -345 69 -126 147 -223 236 -295 109 -87 172 -118 261 -126 62 -6 72 -4 115 21 26 15 52 39 57 52 13 35 -13 119 -73 233 -99 190 -172 371 -202 505 -64 282 -86 406 -86 487 0 37 -5 79 -10 93 -16 42 -16 2608 0 2677 17 75 28 98 44 98 18 0 33 -26 86 -145 24 -55 63 -142 87 -194 23 -51 43 -98 43 -104 0 -6 23 -57 50 -113 28 -56 50 -105 50 -109 0 -3 18 -37 39 -75 22 -38 42 -79 46 -92 4 -13 21 -43 37 -67 17 -25 41 -68 54 -95 81 -169 240 -394 375 -531 162 -165 348 -376 479 -546 58 -74 160 -279 193 -384 14 -45 37 -130 51 -190 15 -61 33 -133 41 -161 8 -28 15 -61 15 -73 0 -13 6 -49 14 -80 7 -31 28 -117 46 -193 38 -154 35 -189 -20 -251 -26 -30 -33 -32 -107 -35 -75 -4 -81 -2 -157 37 -186 96 -332 255 -450 490 -31 61 -71 216 -96 371 -4 25 -12 59 -18 75 -6 17 -14 57 -17 90 -6 51 -12 65 -45 97 -29 30 -45 38 -73 38 -49 0 -116 -31 -152 -71 -59 -66 -65 -77 -102 -180 -37 -104 -37 -104 -38 -329 0 -190 3 -234 18 -280 10 -30 25 -80 35 -110 9 -30 24 -66 32 -80 9 -14 24 -45 34 -69 45 -116 204 -301 353 -412 85 -63 253 -159 279 -159 6 0 31 -9 55 -19 69 -30 203 -59 334 -71 144 -14 333 4 492 46 54 15 116 30 138 36 21 5 44 13 50 17 5 5 37 16 70 27 70 21 215 85 253 113 15 10 61 37 103 59 117 63 198 119 279 196 92 86 109 113 121 191 13 81 -3 131 -51 159 -33 20 -51 21 -270 21 -235 0 -235 0 -306 33 -40 19 -90 52 -112 75 -80 82 -145 216 -162 332 -5 33 -21 107 -36 165 -25 99 -34 134 -71 270 -8 30 -26 83 -39 118 -13 34 -24 68 -24 75 0 20 -105 230 -132 262 -13 17 -40 53 -58 80 -62 92 -208 265 -330 390 -54 55 -134 143 -179 195 -45 52 -102 118 -126 146 -113 132 -276 349 -355 474 -123 194 -232 436 -279 616 -26 100 -6 129 61 87 58 -38 197 -146 266 -209 32 -28 82 -70 112 -94 156 -119 373 -278 430 -316 36 -23 135 -90 220 -149 85 -59 184 -122 220 -140 36 -18 119 -72 185 -119 66 -47 143 -102 171 -121 67 -46 270 -255 321 -331 78 -115 141 -230 173 -314 18 -47 40 -105 50 -130 20 -51 65 -231 74 -300 7 -48 11 -60 52 -185 46 -136 52 -150 88 -211 40 -67 151 -186 218 -232 46 -31 83 -47 193 -83 76 -24 293 -27 352 -5 21 8 63 22 93 31 83 25 265 129 351 201 69 57 149 142 294 310 47 54 96 123 231 324 139 207 317 554 370 722 19 62 42 129 51 149 12 29 14 67 11 180 -3 123 -7 150 -25 184 -45 84 -109 118 -269 140 -355 49 -443 78 -635 211 -87 61 -225 202 -284 289 -22 33 -52 77 -68 97 -15 20 -56 82 -91 137 -109 175 -274 337 -430 423 -96 53 -225 108 -252 108 -13 0 -34 4 -49 10 -27 10 -256 36 -452 50 -62 5 -117 11 -122 15 -6 3 -48 10 -93 15 -190 21 -395 56 -503 86 -27 7 -77 21 -110 30 -131 36 -195 59 -300 110 -109 52 -225 127 -225 144 0 14 30 27 85 38 28 6 68 15 90 21 22 6 66 11 97 11 31 0 69 5 85 11 15 6 57 14 93 19 36 4 90 12 120 18 30 6 107 17 170 26 187 25 260 36 345 51 44 9 121 20 170 26 50 5 112 16 139 24 27 8 62 15 78 15 16 0 54 6 86 14 31 8 89 21 127 29 39 9 106 23 150 32 44 10 107 24 141 31 39 9 123 14 237 14 194 0 208 -3 352 -76 117 -60 224 -178 300 -332 47 -97 66 -152 88 -262 30 -146 35 -166 67 -285 48 -182 82 -260 155 -357 97 -130 218 -209 386 -253 105 -27 278 -13 359 30 14 8 50 25 80 38 30 14 75 42 99 63 46 40 179 233 185 269 6 33 37 177 49 225 6 25 12 68 13 95 1 28 5 111 9 185 3 74 1 203 -4 285 -6 83 -13 177 -15 210 -4 75 -24 213 -32 226 -3 5 -10 38 -15 73 -15 107 -103 360 -151 435 -70 109 -90 131 -158 171 -63 37 -67 38 -145 34 -50 -3 -90 -11 -108 -22 -42 -24 -66 -90 -67 -182 0 -73 7 -104 61 -260 21 -58 47 -139 74 -228 25 -82 43 -206 50 -342 6 -108 4 -136 -13 -201 -27 -100 -51 -147 -101 -192 -31 -28 -50 -37 -76 -37 -48 0 -77 31 -125 133 -34 73 -46 112 -80 272 -5 22 -20 69 -34 104 -15 36 -26 71 -26 80 0 45 -158 288 -229 353 -199 179 -317 253 -496 309 -71 22 -147 47 -168 55 -28 10 -91 14 -250 14 -203 0 -217 -1 -332 -31 -66 -16 -147 -34 -180 -39 -88 -13 -182 -36 -250 -60 -33 -12 -78 -26 -100 -31 -22 -6 -50 -17 -62 -25 -12 -8 -32 -14 -45 -14 -12 0 -58 -11 -102 -23 -286 -83 -390 -102 -842 -152 -73 -8 -151 -19 -175 -24 -59 -14 -256 -14 -264 -1 -10 16 12 37 88 83 94 57 96 58 227 123 114 57 378 191 582 297 114 60 138 74 293 175 55 36 116 75 135 87 19 11 73 46 120 78 110 73 335 194 374 202 17 4 76 19 131 35 150 42 312 56 476 41 74 -6 166 -18 204 -26 39 -8 105 -17 148 -20 43 -3 89 -10 103 -15 14 -6 56 -10 93 -10 37 0 91 -6 121 -14 30 -8 73 -14 95 -14 22 1 90 -2 150 -6 215 -14 376 22 500 114 89 66 116 107 159 247 21 68 21 227 0 318 -26 114 -82 265 -124 337 -52 86 -188 257 -237 295 -61 49 -171 105 -231 119 -114 27 -182 -10 -217 -117 -17 -52 -17 -72 5 -174 6 -27 12 -89 13 -136 1 -82 -1 -89 -33 -143 -40 -65 -97 -110 -185 -146 -58 -24 -68 -25 -295 -24 -156 0 -258 5 -305 14 -94 19 -381 19 -460 1 -163 -36 -383 -129 -474 -199 -20 -16 -56 -40 -81 -55 -25 -15 -85 -61 -135 -103 -49 -41 -115 -94 -145 -116 -30 -23 -80 -64 -110 -93 -30 -28 -77 -66 -105 -84 -27 -19 -61 -44 -75 -56 -34 -31 -253 -176 -320 -212 -94 -51 -257 -133 -263 -133 -4 0 -35 -13 -69 -28 -35 -16 -90 -34 -123 -41 -33 -7 -74 -16 -91 -22 -37 -11 -64 -12 -64 -1 0 27 180 280 300 422 30 36 67 81 81 100 15 19 83 98 153 175 70 77 141 158 159 180 17 22 116 121 220 220 261 248 434 373 702 504 165 81 229 106 357 139 41 11 108 30 149 42 40 12 97 26 124 31 28 4 91 14 141 23 115 18 310 90 415 153 119 70 214 167 266 273 55 113 67 184 53 307 -17 143 -56 251 -148 414 -35 62 -372 400 -452 454 -25 16 -61 42 -80 57 -19 15 -52 34 -72 42 -20 9 -39 20 -43 26 -12 20 -192 138 -255 167 -167 79 -233 89 -359 54 -69 -19 -197 -96 -301 -181 -25 -21 -74 -54 -110 -75 -36 -21 -81 -48 -100 -60 -19 -12 -64 -34 -100 -49 -36 -15 -83 -36 -105 -46 -22 -10 -76 -24 -120 -31 -88 -13 -202 -41 -233 -58 -11 -6 -49 -21 -86 -34 -256 -93 -523 -380 -801 -862 -38 -66 -84 -138 -101 -160 -17 -23 -47 -66 -67 -97 -20 -31 -65 -86 -100 -122 -84 -86 -108 -88 -142 -13 -22 46 -25 66 -25 174 0 68 4 142 9 165 17 79 43 212 51 263 8 58 34 156 60 235 36 108 121 346 146 407 37 95 159 311 210 373 96 116 138 161 173 182 20 12 52 34 71 49 53 42 187 106 260 125 74 19 217 21 295 3 28 -6 100 -26 160 -44 141 -43 152 -45 260 -55 155 -15 205 16 205 127 0 66 -8 86 -66 166 -94 132 -304 260 -554 339 -196 61 -221 67 -325 78 -49 6 -106 15 -125 21 -42 13 -332 6 -433 -10 -98 -15 -221 -59 -281 -98 -28 -19 -64 -42 -81 -50 -37 -19 -174 -158 -215 -218 -52 -76 -78 -147 -121 -330 -17 -74 -19 -167 -29 -1185 -12 -1289 -24 -1762 -44 -1835 -8 -27 -19 -77 -26 -110 -26 -130 -62 -262 -84 -311 -36 -78 -94 -164 -111 -164 -19 0 -53 54 -61 99 -4 19 -13 46 -20 60 -8 14 -14 35 -14 46 0 11 -6 40 -14 65 -45 137 -81 388 -86 590 -1 36 -6 117 -11 180 -5 63 -11 651 -13 1305 -5 1181 -5 1191 -27 1275 -29 113 -95 273 -138 335 -97 139 -260 257 -431 312 -127 40 -360 60 -460 38z m-1285 -1286 c39 -11 81 -27 95 -34 14 -8 41 -21 60 -30 19 -8 53 -25 75 -36 22 -12 52 -28 67 -36 29 -15 247 -217 295 -273 114 -134 265 -361 400 -603 21 -37 67 -115 103 -172 215 -344 304 -496 387 -660 113 -223 205 -419 233 -500 17 -49 44 -124 59 -165 38 -98 53 -146 62 -195 4 -22 19 -71 33 -108 37 -96 32 -177 -10 -177 -72 0 -276 218 -524 560 -41 56 -129 175 -195 263 -66 88 -144 194 -174 236 -29 42 -74 100 -100 130 -25 29 -68 82 -96 116 -128 162 -181 220 -403 443 -232 233 -368 353 -525 462 -44 30 -106 75 -139 100 -80 60 -135 94 -248 152 -132 69 -155 88 -176 150 -16 49 -16 56 0 124 14 57 26 83 58 119 41 47 137 102 227 132 109 36 315 37 436 2z m5922 -308 c76 -38 134 -127 162 -243 12 -55 -2 -130 -37 -187 -26 -42 -108 -104 -169 -127 -27 -10 -102 -39 -168 -65 -66 -26 -146 -55 -177 -64 -79 -23 -332 -154 -451 -233 -54 -37 -122 -82 -150 -100 -29 -18 -81 -56 -116 -85 -36 -28 -93 -75 -127 -103 -106 -85 -393 -361 -519 -498 -66 -72 -140 -151 -166 -176 -25 -25 -59 -63 -75 -85 -16 -22 -91 -107 -168 -190 -76 -82 -175 -197 -220 -255 -97 -125 -236 -270 -259 -270 -25 0 -31 42 -17 133 13 85 63 265 98 352 11 28 30 74 41 103 38 95 181 372 286 552 21 36 57 99 81 140 42 74 113 181 229 346 81 115 314 392 367 437 24 20 77 68 118 108 73 70 162 135 224 165 17 8 63 33 101 56 97 56 151 82 215 104 30 9 91 30 135 45 73 25 154 48 245 70 19 4 67 17 105 29 39 11 95 25 125 30 30 5 78 17 105 25 61 18 130 13 182 -14z m-2035 -4707 c35 -9 68 -19 73 -23 6 -4 55 -24 110 -45 55 -21 123 -47 150 -58 92 -37 239 -89 350 -124 207 -65 213 -66 340 -90 17 -3 84 -18 150 -34 66 -16 208 -43 315 -60 107 -18 216 -40 242 -51 26 -10 58 -19 71 -19 35 0 174 -52 236 -89 109 -65 168 -111 231 -183 107 -119 135 -160 215 -313 21 -38 48 -84 60 -101 13 -17 33 -48 45 -69 59 -104 213 -279 299 -340 24 -16 56 -39 71 -50 16 -11 73 -47 127 -80 54 -33 124 -85 156 -115 53 -50 60 -61 68 -109 10 -67 -1 -122 -42 -204 -48 -95 -108 -174 -201 -263 -105 -100 -195 -154 -312 -184 -77 -21 -95 -22 -141 -13 -75 16 -163 62 -194 100 -30 37 -93 178 -123 273 -11 35 -31 89 -45 120 -14 30 -33 80 -43 110 -25 76 -120 262 -174 340 -100 144 -273 327 -388 410 -46 33 -111 81 -145 105 -69 50 -221 138 -388 225 -60 32 -178 93 -260 136 -83 44 -171 88 -195 99 -25 11 -73 37 -107 58 -34 21 -80 48 -102 60 -231 124 -571 462 -571 568 0 25 4 29 29 29 16 0 58 -7 93 -16z m-2168 -450 c10 -27 7 -59 -12 -95 -10 -19 -26 -57 -36 -84 -38 -100 -160 -343 -239 -475 -133 -223 -404 -533 -606 -694 -38 -31 -73 -60 -76 -66 -6 -10 -70 -54 -260 -180 -263 -174 -376 -269 -474 -395 -89 -115 -105 -143 -253 -440 -163 -324 -221 -400 -353 -461 -48 -22 -76 -27 -140 -28 -71 -1 -87 3 -146 32 -37 18 -80 47 -98 65 -112 116 -140 160 -184 295 -19 59 -22 88 -22 252 0 200 2 208 67 370 52 130 59 143 111 215 121 167 230 266 467 425 64 43 394 197 515 240 28 10 95 39 150 65 55 26 134 60 176 75 42 16 119 51 170 78 52 28 135 71 184 98 264 139 566 349 786 546 78 69 233 178 255 178 6 0 15 -7 18 -16z M4823 2137 c-29 -12 -76 -43 -106 -68 -49 -44 -142 -170 -182 -248 -18 -35 -61 -193 -75 -271 -50 -292 -146 -503 -303 -667 -73 -76 -120 -105 -234 -142 -91 -30 -289 -108 -339 -134 -59 -31 -124 -120 -124 -168 0 -40 42 -110 83 -140 120 -87 289 -132 502 -133 152 -1 217 14 343 76 102 51 215 148 309 266 88 110 120 162 181 292 105 225 140 340 213 700 23 118 43 361 36 456 -3 40 -12 85 -20 100 -20 38 -65 80 -100 93 -44 17 -127 11 -184 -12z"></path></g></svg>',
    icon_source_url: 'https://cmem.ai/assets/cmem/cmem-mark.svg',
    icon_source_sha256: '398888aadeb7507a2b9afe1f1ab85e9b158b301dd4a59c0394375fce07293544',
    category: 'developer',
    description_zh: '检索和保存跨会话的持久代理记忆，支持渐进式披露、时间线上下文与按项目隔离的观察记录。',
    description_en: 'Search and save persistent cross-session agent memory with progressive disclosure, timeline context, and per-project observations.',
    description_es: 'Busca y guarda memoria persistente de agentes entre sesiones con divulgación progresiva, contexto cronológico y observaciones por proyecto.',
    description_fr: 'Recherchez et enregistrez la mémoire persistante des agents entre sessions avec divulgation progressive, chronologie et observations par projet.',
    description_ko: '점진적 공개, 타임라인 맥락, 프로젝트별 관찰 기록을 통해 세션 간 영구 에이전트 메모리를 검색하고 저장합니다.',
    description_de: 'Suchen und speichern Sie sitzungsübergreifendes Agentengedächtnis mit schrittweiser Offenlegung, Zeitachsenkontext und projektbezogenen Beobachtungen.',
    description_ru: 'Ищите и сохраняйте долговременную память агентов между сессиями с поэтапным раскрытием, хронологическим контекстом и изоляцией по проектам.',
    description_it: 'Cerca e salva la memoria persistente degli agenti tra le sessioni con divulgazione progressiva, contesto cronologico e osservazioni per progetto.',
    description_ja: '段階的開示、タイムライン文脈、プロジェクト単位の観測記録を備えたセッション横断の永続エージェントメモリを検索・保存します。',
    description_pt: 'Pesquise e salve memória persistente de agentes entre sessões com divulgação progressiva, contexto cronológico e observações por projeto.',
    auth_mode: 'mcp_dcr',
    oauth_client_metadata: true,
    transport_template: {
      kind: 'streamable-http',
      url: 'https://cmem.ai/api/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'close',
    display_name: 'Close',
    icon_svg: '<svg viewBox="0 0 64 60" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M32 47C14.06 47 0 39.53 0 30C0 20.47 14.06 13 32 13C49.94 13 64 20.47 64 30C64 39.53 49.94 47 32 47ZM32 18C19.23 18 5 22.93 5 30C5 37.07 19.23 42 32 42C44.77 42 59 37.07 59 30C59 22.93 44.77 18 32 18Z" fill="#4EC375"/><path d="M42.83 59.04C34.81 59.04 24.55 51.11 17.27 38.5C13.14 31.35 10.63 23.8 10.19 17.23C9.71 10.03 11.77 4.73 15.99 2.29C20.21-.15 25.84.72 31.83 4.73C37.3 8.4 42.58 14.35 46.71 21.5C55.68 37.04 56.24 52.95 47.99 57.71C46.43 58.61 44.69 59.04 42.82 59.04h.01ZM21.25 5.94c-1.04 0-1.97.22-2.75.68c-2.45 1.41-3.66 5.16-3.32 10.28c.39 5.82 2.67 12.61 6.42 19.11c6.38 11.06 17.77 20.92 23.89 17.38c6.12-3.54 3.28-18.32-3.11-29.38c-3.75-6.5-8.49-11.87-13.33-15.11c-2.9-1.94-5.6-2.94-7.81-2.94l.01-.02Z" fill="#1463FF"/><path d="M21.24 59.07c-1.91 0-3.67-.45-5.24-1.36c-4.22-2.44-6.29-7.74-5.8-14.94c.44-6.57 2.95-14.12 7.08-21.27C26.25 5.96 39.75-2.48 48 2.29c8.25 4.77 7.69 20.67-1.28 36.21c-4.13 7.15-9.41 13.1-14.88 16.77c-3.76 2.52-7.38 3.8-10.6 3.8ZM42.62 5.89c-6.36 0-15.53 8.61-21.02 18.11c-3.75 6.5-6.03 13.28-6.42 19.11c-.34 5.12.87 8.86 3.32 10.28c2.45 1.41 6.29.59 10.56-2.27c4.85-3.25 9.58-8.62 13.33-15.11c6.38-11.06 9.23-25.85 3.11-29.38c-.86-.5-1.83-.73-2.88-.73v-.01Z" fill="#FFBC00"/><path d="M32 42C19.23 42 5 37.07 5 30H0c0 9.53 14.06 17 32 17v-5Z" fill="#4EC375"/><path d="M33.15 12.15c-1.34-1.24-2.71-2.34-4.09-3.27c-1.36-.91-2.68-1.62-3.92-2.11l1.66-4.72c1.64.63 3.33 1.52 5.05 2.68c1.81 1.22 3.61 2.68 5.35 4.36l-4.04 3.06h-.01Z" fill="#1463FF"/><path d="M37.16 52.48c-2.16-1.16-4.41-2.89-6.59-4.98l-3.83 3.33c2.24 2.17 4.54 3.95 6.82 5.29l3.61-3.64h-.01Z" fill="#1463FF"/><path d="M55.04 23.89C49.92 20.25 40.63 18 32 18v-5c10.05 0 18.88 2.34 24.71 6.08l-1.67 4.81Z" fill="#4EC375"/></svg>',
    category: 'productivity',
    description_zh: '查询和更新 Close CRM leads、contacts、opportunities、tasks 与沟通记录。',
    description_en: 'Query and update Close CRM leads, contacts, opportunities, tasks, and communication records.',
    description_es: "Consulta y actualiza clientes potenciales, contactos, oportunidades, tareas y registros de comunicación de Close CRM.",
    description_fr: "Interrogez et mettez à jour les prospects, les contacts, les opportunités, les tâches et les enregistrements de communication Close CRM.",
    description_ko: "Close CRM 잠재 고객, 연락처, 영업 기회, 작업, 커뮤니케이션 기록을 조회하고 업데이트합니다.",
    description_de: "Fragen Sie Close CRM-Leads, Kontakte, Verkaufschancen, Aufgaben und Kommunikationsaufzeichnungen ab und aktualisieren Sie sie.",
    description_ru: "Запрашивайте и обновляйте потенциальных клиентов, контакты, возможности продаж, задачи и записи общения Close CRM.",
    description_it: "Consulta e aggiorna potenziali clienti, contatti, opportunità, attività e registri delle comunicazioni di Close CRM.",
    description_ja: "Close CRM の見込み客、連絡先、商談、タスク、連絡記録を検索・更新します。",
    description_pt: "Consulte e atualize leads, contatos, oportunidades, tarefas e registros de comunicação Close CRM.",
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.close.com/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'webflow',
    display_name: 'Webflow',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#146EF5" d="m24 4.515-7.658 14.97H9.149l3.205-6.204h-.144C9.566 16.713 5.621 18.973 0 19.485v-6.118s3.596-.213 5.71-2.435H0V4.515h6.417v5.278l.144-.001 2.622-5.277h4.854v5.244h.144l2.72-5.244H24Z"/></svg>',
    category: 'productivity',
    description_zh: '查看和更新 Webflow 站点、页面、CMS 内容、SEO 信息与资源文件。',
    description_en: 'View and update Webflow sites, pages, CMS content, SEO metadata, and assets.',
    description_es: "Consulta y actualiza sitios, páginas, contenido del CMS, metadatos SEO y recursos de Webflow.",
    description_fr: "Consultez et mettez à jour les sites, les pages, le contenu CMS, les métadonnées SEO et les ressources Webflow.",
    description_ko: "Webflow 사이트, 페이지, CMS 콘텐츠, SEO 메타데이터, 에셋을 조회하고 업데이트합니다.",
    description_de: "Sehen Sie Webflow-Websites, Seiten, CMS-Inhalte, SEO-Metadaten und Assets ein und aktualisieren Sie sie.",
    description_ru: "Просматривайте и обновляйте сайты, страницы, контент CMS, метаданные SEO и ресурсы Webflow.",
    description_it: "Visualizza e aggiorna siti, pagine, contenuti CMS, metadati SEO e risorse di Webflow.",
    description_ja: "Webflow のサイト、ページ、CMS コンテンツ、SEO メタデータ、アセットを表示・更新します。",
    description_pt: "Consulte e atualize sites, páginas, conteúdo CMS, metadados SEO e recursos Webflow.",
    auth_mode: 'mcp_dcr',
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.webflow.com/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'slack',
    display_name: 'Slack',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#E01E5A" d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z"/><path fill="#36C5F0" d="M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z"/><path fill="#2EB67D" d="M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z"/><path fill="#ECB22E" d="M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/></svg>',
    category: 'communication',
    description_zh: '发消息、读频道、自动化工作区任务。',
    description_en: 'Post messages, browse channels, automate workspace tasks.',
    description_es: "Publica mensajes, explora canales y automatiza tareas del espacio de trabajo.",
    description_fr: "Publiez des messages, parcourez les canaux et automatisez les tâches de l’espace de travail.",
    description_ko: "메시지를 게시하고 채널을 살펴보고 워크스페이스 작업을 자동화합니다.",
    description_de: "Veröffentlichen Sie Nachrichten, durchsuchen Sie Kanäle und automatisieren Sie Aufgaben im Arbeitsbereich.",
    description_ru: "Публикуйте сообщения, просматривайте каналы, автоматизируйте задачи рабочего пространства.",
    description_it: "Pubblica messaggi, esplora i canali, automatizza le attività dell'area di lavoro.",
    description_ja: "メッセージを投稿し、チャンネルを閲覧して、ワークスペースの作業を自動化します。",
    description_pt: "Publique mensagens, navegue por canais e automatize tarefas do espaço de trabalho.",
    auth_mode: 'server_bridge',
    oauth: { provider_id: 'slack' },
    // Official Slack remote MCP (launched Feb 2026). Streamable HTTP — Slack does not support
    // SSE-based MCP connections. The `xoxb-*` bot token from `oauth.v2.access` goes through
    // `Authorization: Bearer <token>`; apply-template.ts normalizes the Slack-returned
    // `token_type: "bot"` to "Bearer" before the header is built.
    transport_template: {
      kind: 'streamable-http',
      url: 'https://mcp.slack.com/mcp',
      oauth_header_key: 'Authorization',
    },
  },
  {
    id: 'gmail',
    search_aliases: ['谷歌邮箱'],
    display_name: 'Gmail',
    icon_svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#4285f4" d="M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.91 1.528-1.145C21.69 2.28 24 3.434 24 5.457z"/><path fill="#34a853" d="M5.455 21.003V11.73l-3.819-2.864v10.5c0 .904.732 1.637 1.636 1.637z"/><path fill="#ea4335" d="M18.545 21.003V11.73l3.819-2.864v10.5a1.636 1.636 0 0 1-1.636 1.637z"/><path fill="#fbbc04" d="M5.455 11.73 12 16.64l6.545-4.91V4.64L12 9.548 5.455 4.64z"/><path fill="#c5221f" d="M0 5.457v3.41l5.455 4.092V4.64L3.927 3.494C2.309 2.28 0 3.434 0 5.457z"/></svg>',
    category: 'communication',
    description_zh: '读 / 发邮件、整理收件箱。',
    description_en: 'Read and send mail, organize the inbox.',
    description_es: 'Lee y envía correos, y organiza la bandeja de entrada.',
    description_fr: 'Lisez et envoyez des e-mails, et organisez la boîte de réception.',
    description_ko: '메일을 읽고 보내고 받은편지함을 정리합니다.',
    description_de: 'Lesen und senden Sie E-Mails und organisieren Sie den Posteingang.',
    description_ru: 'Читайте и отправляйте письма, упорядочивайте входящие.',
    description_it: 'Leggi e invia email, organizza la posta in arrivo.',
    description_ja: 'メールを読み取り・送信し、受信トレイを整理します。',
    description_pt: 'Leia e envie e-mails e organize a caixa de entrada.',
    requires_credits: true,
    auth_mode: 'composio',
    transport_template: null,
    usage_metering: { provider: 'composio', credits_milli_per_call: 420 },
  },
  ...GOOGLE_ENTRIES,
  OPENSEO_ENTRY,
  {
    id: 'bing-webmaster',
    display_name: 'Bing Webmaster Tools',
    icon_svg: '<svg xmlns="http://www.w3.org/2000/svg" xml:space="preserve" viewBox="86.7 -0.45 338.46 512.29"><radialGradient id="bing-a" cx="-49.449" cy="651.998" r=".5" gradientTransform="matrix(-346.4626 -399.8405 -287.7029 249.2952 170863.313 -181950.234)" gradientUnits="userSpaceOnUse"><stop offset="0" style="stop-color:#00cacc"/><stop offset="1" style="stop-color:#048fce"/></radialGradient><path d="M257.9 161.5c-9.4 1.1-16.6 8.8-17.3 18.4c-.3 4.2-.2 4.4 9.2 28.7c21.5 55.3 26.7 68.6 27.6 70.4c2.1 4.5 5.1 8.8 8.8 12.6c2.9 2.9 4.7 4.5 7.9 6.6c5.6 3.7 8.4 4.8 30.2 11.2c21.2 6.3 32.8 10.5 42.8 15.4c13 6.4 22 13.7 27.7 22.4c4.1 6.2 7.7 17.4 9.3 28.6c.6 4.4.6 14.1 0 18.1c-1.3 8.6-4 15.8-8.1 21.9c-2.2 3.2-1.4 2.7 1.7-1.2c8.9-11.1 18-30 22.6-47.2c5.6-20.8 6.4-43.1 2.2-64.3c-8.1-41.2-34.1-76.7-70.7-96.7c-2.3-1.3-11.1-5.8-22.9-12c-1.8-.9-4.3-2.2-5.5-2.9c-1.2-.6-3.7-1.9-5.5-2.9c-1.8-.9-7-3.6-11.5-6s-9.6-5-11.3-5.9c-5.1-2.7-8.5-4.4-11-5.8c-11.8-6.2-16.7-8.6-18.2-9.1s-5.3-1-6.2-1c0 .5-.9.6-1.8.7" style="fill-rule:evenodd;clip-rule:evenodd;fill:url(#bing-a)"/><radialGradient id="bing-b" cx="-49.633" cy="652.268" r=".5" gradientTransform="matrix(526.0025 -225.395 -375.6281 -876.6003 271248.438 561048.813)" gradientUnits="userSpaceOnUse"><stop offset="0" style="stop-color:#00bbec"/><stop offset="1" style="stop-color:#2756a9"/></radialGradient><path d="M283.5 367.8c-.7.4-1.6.9-2 1.2c-.5.3-1.5.9-2.3 1.4c-2.9 1.8-10.8 6.6-17.5 10.8c-4.4 2.7-5.1 3.1-10.7 6.6c-2 1.2-4.1 2.6-4.7 2.9c-.6.4-3.2 1.9-5.7 3.5s-7 4.3-9.8 6.1c-2.9 1.8-8 4.9-11.4 7s-7.9 4.9-9.9 6.1c-2.1 1.3-4 2.5-4.2 2.7c-.4.3-18.8 11.7-28 17.4c-7 4.3-15.1 7.1-23.4 8.2c-3.9.5-11.2.5-15 0c-10.5-1.4-20.1-5.3-28.3-11.5c-3.2-2.4-9.3-8.5-11.7-11.6c-5.5-7.4-9-15.3-10.9-24.3c-.4-2.1-.8-3.8-.9-3.9c-.2-.2.1 3 .7 7c.6 4.2 1.8 10.4 3.2 15.6c10.3 40.7 39.8 73.8 79.6 89.5c11.5 4.5 23 7.4 35.6 8.8c4.7.5 18.1.7 23.1.4c22.6-1.7 42.4-8.4 62.6-21.2c1.8-1.1 5.2-3.3 7.5-4.7c2.3-1.5 5.3-3.3 6.6-4.2c1.3-.8 2.8-1.8 3.4-2.1c.6-.4 1.8-1.1 2.7-1.7s4.6-2.9 8.2-5.2l14.7-9.3l5-3.2l.2-.1l.6-.4l.3-.2l3.7-2.3l12.8-8.1c16.3-10.3 21.2-13.9 28.8-21.3c3.2-3.1 7.9-8.4 8.2-9.1c0-.1.9-1.4 1.9-2.9c4-5.9 6.7-13.2 8-21.8c.6-4 .6-13.7 0-18.1c-1.2-8.5-3.9-18.1-6.8-24.3c-4.8-10.1-15-19.2-29.7-26.6c-4.1-2-8.2-3.9-8.7-3.9c-.2 0-13.9 8.4-30.4 18.6s-30.8 19-31.8 19.7c-1 .6-2.7 1.7-3.8 2.3z" style="fill:url(#bing-b)"/><linearGradient id="bing-c" x1="145.867" x2="145.867" y1="512" y2="69.801" gradientTransform="matrix(1 0 0 -1 0 512)" gradientUnits="userSpaceOnUse"><stop offset="0" style="stop-color:#00bbec"/><stop offset="1" style="stop-color:#2756a9"/></linearGradient><path d="m86.7 318.8l.1 71l.9 4.1c2.9 12.9 7.9 22.2 16.5 30.8c4.1 4.1 7.2 6.5 11.6 9.1c9.3 5.5 19.4 8.3 30.4 8.2c11.5 0 21.5-2.9 31.8-9.2c1.7-1.1 8.5-5.2 15.1-9.3l11.9-7.4V170.4c0-49.2-.1-78.4-.2-80.7c-1-14.4-7-27.6-17.1-37.7c-3.1-3.1-5.8-5.1-13.7-10.6c-3.9-2.7-11.1-7.7-16-11c-4.9-3.4-12.9-8.9-17.8-12.3s-12-8.3-15.6-10.8C117 2 116.4 1.7 114 .8c-3-1.1-6.2-1.5-9.2-1.1c-8.8 1-15.9 7.3-17.7 16c-.3 1.3-.3 19.3-.3 116.7v115.1z" style="fill:url(#bing-c)"/></svg>',
    category: 'data',
    description_zh: '查看 Bing 搜索流量：关键词、点击/曝光/排名、各页面表现（ChatGPT/Copilot 检索基于 Bing 索引）。',
    description_en: 'View Bing search traffic — queries, clicks/impressions/position and per-page stats (ChatGPT/Copilot retrieval runs on the Bing index).',
    description_es: "Consulta el tráfico de búsqueda de Bing: consultas, clics/impresiones/posición y estadísticas por página (la recuperación de información de ChatGPT/Copilot utiliza el índice de Bing).",
    description_fr: "Consultez le trafic de recherche Bing : requêtes, clics, impressions, position et statistiques par page (la recherche de ChatGPT/Copilot s’appuie sur l’index Bing).",
    description_ko: "Bing 검색 트래픽의 검색어, 클릭수·노출수·순위, 페이지별 통계를 확인합니다(ChatGPT/Copilot 검색은 Bing 색인을 사용합니다).",
    description_de: "Sehen Sie Bing-Suchzugriffe ein: Suchanfragen, Klicks/Impressionen/Position und Statistiken pro Seite (die Informationssuche von ChatGPT/Copilot nutzt den Bing-Index).",
    description_ru: "Просматривайте поисковый трафик Bing: запросы, клики, показы, позиции и статистику по страницам (поиск ChatGPT/Copilot работает на индексе Bing).",
    description_it: "Visualizza il traffico di ricerca di Bing — ricerche, clic/impressioni/posizione e statistiche per pagina (il recupero delle informazioni di ChatGPT/Copilot si basa sull'indice di Bing).",
    description_ja: "Bing の検索クエリ、クリック数、表示回数、順位、ページ別統計を確認します（ChatGPT/Copilot の検索は Bing インデックスを使用します）。",
    description_pt: "Consulte tráfego de pesquisa Bing: consultas, cliques, impressões, posição e estatísticas por página (a busca do ChatGPT/Copilot usa o índice Bing).",
    auth_mode: 'server_bridge',
    oauth: { provider_id: 'bing' },
    // Read-only Webmaster scope. Standalone connector (own provider on Server, NOT Google). Its
    // REST API is wrapped by a local stdio adapter (no hosted MCP server), mirroring the GSC
    // connector; the access_token is injected through BING_ACCESS_TOKEN at spawn time.
    required_oauth_scopes: ['webmaster.read'],
    transport_template: {
      kind: 'stdio',
      command: '${ORKAS_NODE}',
      args: ['${ORKAS_PC_DIR}/bin/bing-webmaster-mcp-server.cjs'],
      oauth_env_key: 'BING_ACCESS_TOKEN',
      proxy_target_url: 'https://www.bing.com/webmaster/api.svc/json',
    },
  },
];

let catalogSnapshot: { revision: number; byId: Map<string, CatalogEntry> } | undefined;

function catalogIndex(): Map<string, CatalogEntry> {
  const revision = getRemoteConfigRevision();
  if (catalogSnapshot?.revision === revision) return catalogSnapshot.byId;
  const byId = new Map<string, CatalogEntry>();
  for (const entry of CONNECTOR_CATALOG) byId.set(entry.id, entry);
  for (const entry of getServerConnectorCatalogConfig()) {
    const existing = byId.get(entry.id);
    const serverEntry = entry as CatalogEntry;
    // Released local/official connectors are authoritative. A stale Server-side Composio row
    // with the same id must not roll a migrated connector back to third-party auth/metering.
    if (existing && (existing.auth_mode !== 'composio' || serverEntry.auth_mode !== 'composio')) continue;
    if (existing?.auth_mode === 'composio' && serverEntry.auth_mode === 'composio') {
      byId.set(entry.id, {
        ...existing,
        composio: serverEntry.composio,
        usage_metering: serverEntry.usage_metering || existing.usage_metering,
        requires_credits: serverEntry.requires_credits ?? existing.requires_credits,
        availability: serverEntry.availability || existing.availability,
        disabled_reason: serverEntry.disabled_reason || existing.disabled_reason,
        unavailable_reason: serverEntry.unavailable_reason || existing.unavailable_reason,
      });
      continue;
    }
    byId.set(entry.id, serverEntry);
  }
  catalogSnapshot = { revision, byId };
  return byId;
}

export function connectorCatalog(): CatalogEntry[] {
  return structuredClone(Array.from(catalogIndex().values()));
}

/** Membership checks must not clone catalog transport, policy or icon data. */
export function isCatalogConnectorId(id: string): boolean {
  return catalogIndex().has(id);
}

export function findCatalogEntry(id: string): CatalogEntry | null {
  const entry = catalogIndex().get(id);
  // Callers may prepare transport/policy data locally without changing future lookups.
  return entry ? structuredClone(entry) : null;
}
