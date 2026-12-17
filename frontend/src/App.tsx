import RunningPage from './RunningPage';
import BudgetPage from './BudgetPage';

const modules = [
  { id: 'budgeting', title: 'Budgeting', description: 'Review transactions, categorize purchases, and see what you spent.', action: 'Open ledger' },
  { id: 'running', title: 'Running', description: 'Track your mileage over time and explore your Strava running history.', action: 'View mileage' },
];

export default function App() {
  const path = window.location.pathname.replace(/\/$/, '');
  const running = path === '/running';
  const plaidReturn = path === '/budgeting/plaid/callback';
  const netWorth = path === '/net-worth';
  const budgeting = path === '/budgeting' || plaidReturn || netWorth;
  const home = !running && !budgeting;

  return (
    <div className={home ? 'shell home-shell' : running ? 'shell running-shell' : 'shell budget-shell'}>
      <header className="header">
        <a className="brand" href="/" aria-label="Personal OS home"><span className="brand-mark">p.</span>Personal OS</a>
        {(running || budgeting) && <a className="header-link" href="/">Back to workspace <span aria-hidden="true">↗</span></a>}
      </header>
      <main>
        {running ? <RunningPage /> : budgeting ? <BudgetPage plaidReturn={plaidReturn} netWorth={netWorth} /> : <>
          <h1 className="home-title">Your workspace</h1>
          <nav className="home-grid" aria-label="Workspace tools">
            {modules.map(module => <a className={`home-card home-${module.id}`} key={module.id} href={`/${module.id}`}
              aria-labelledby={`home-${module.id}-title`} aria-describedby={`home-${module.id}-description`}>
              <img className="home-card-photo" src={`/home-${module.id}.webp`} alt="" width={1440} height={720} />
              <div className="home-card-content">
                <h2 id={`home-${module.id}-title`}>{module.title}</h2>
                <p id={`home-${module.id}-description`}>{module.description}</p>
                <div className="home-card-action" aria-hidden="true"><span>{module.action}</span><span className="home-arrow">↗</span></div>
              </div>
            </a>)}
          </nav>
        </>}
      </main>
    </div>
  );
}
