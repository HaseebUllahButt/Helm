/**
 * The vendor mark for each agent.
 *
 * These are the real, single-colour logo shapes rather than Helm-made
 * approximations. They stay inline so the PWA never waits on a third-party
 * asset, and `currentColor` lets the existing restrained engine palette work
 * in every place the mark appears.
 *
 * Sources: Anthropic's Claude mark, OpenAI's Blossom, opencode's official
 * square brand mark, Cognition's Devin mark, xAI's Grok mark, Cursor's cube,
 * Mistral's pixel M (from mistral.ai),
 * pi's block mark (from pi.dev), omp's gradient pi (from omp.sh), Google's
 * Gemini spark, Moonshot's Kimi mark, Meta's Muse mark, and Google's
 * Antigravity arch (the "jetski" logo the Antigravity IDE ships). OpenCode 2
 * keeps the square mark and adds a round "2" badge so the two CLIs are
 * distinguishable.
 *
 * Every mark is in its maker's own colours. Mistral's rows, Gemini's spark,
 * OMP's and Antigravity's gradients are drawn here; the rest take one colour
 * from styles.css.
 */

import { memo, useId } from 'react';
import { MAKER_MARKS } from './makerMarks';

// Shared with the connector logos, where the same vendors appear.
export const CLAUDE_PATH = 'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z';
export const OPENAI_PATH = 'M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z';

const shell = {
  claude: 'Claude Code', codex: 'Codex', opencode: 'opencode', opencode2: 'OpenCode 2', devin: 'Devin',
  grok: 'Grok', cursor: 'Cursor', vibe: 'Mistral Vibe', pi: 'Pi', omp: 'OMP',
  agy: 'Antigravity CLI', antigravity: 'Antigravity', gemini: 'Gemini', kimi: 'Kimi', muse: 'Muse',
  webchat: 'Web chat',
};

const common = {
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  'aria-hidden': true as const,
  focusable: 'false' as const,
};

export const EngineMark = memo(function EngineMark({ engine, className = '' }: { engine?: string; className?: string }) {
  // A record from an older or broken machine can carry an empty engine name.
  const label = shell[engine as keyof typeof shell] || (typeof engine === 'string' && engine) || 'agent';
  // A gradient is referenced by id, and a list renders many marks - some in
  // a hidden sidebar, where a shared id would leave the visible ones unfilled.
  const gradient = `mark${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  if (engine === 'claude') {
    return (
      <span className={`mark claude ${className}`} title={label}>
        <svg {...common} fill="currentColor">
          <path d={CLAUDE_PATH} />
        </svg>
      </span>
    );
  }

  if (engine === 'codex') {
    return (
      <span className={`mark codex ${className}`} title={label}>
        <svg {...common} fill="currentColor" fillRule="evenodd">
          <path d={OPENAI_PATH} />
        </svg>
      </span>
    );
  }

  if (engine === 'opencode') {
    return (
      <span className={`mark opencode ${className}`} title={label}>
        <svg {...common} fill="currentColor">
          <path d="M22 24H2V0h20zM17 4.8H7v14.4h10z" />
        </svg>
      </span>
    );
  }

  if (engine === 'opencode2') {
    return (
      <span className={`mark opencode2 ${className}`} title={label}>
        <svg {...common} fill="currentColor">
          <path d="M22 24H2V0h20zM17 4.8H7v14.4h10z" />
          <circle cx="16.95" cy="16.95" r="5.6" fill="currentColor" stroke="#14161b" strokeWidth="1.2" />
          <path d="M16.9 13.6c1.7 0 2.8.9 2.8 2.2 0 .9-.5 1.6-1.5 2.2l-1.1.7h2.8v1.4h-5.1v-1.2l2.5-1.6c.6-.4.9-.8.9-1.2 0-.4-.3-.7-.8-.7s-.8.3-1 .9l-1.3-.4c.3-1.4 1.3-2.3 2.8-2.3z" fill="#14161b" />
        </svg>
      </span>
    );
  }

  if (engine === 'devin') {
    return (
      <span className={`mark devin ${className}`} title={label}>
        <svg {...common} fill="currentColor" fillRule="evenodd">
          <path d="M2.033 9.867l2.554 1.483a.589.589 0 00.592 0l2.554-1.483.01-.008a.608.608 0 00.11-.084l.013-.015a.631.631 0 00.076-.1c.003-.005.008-.01.01-.016a.558.558 0 00.052-.125l.007-.028a.611.611 0 00.019-.14V7.868c0-.572.307-1.105.8-1.392a1.595 1.595 0 011.598 0l1.277.742a.54.54 0 00.129.053l.028.01c.044.01.088.015.133.016h.006l.013-.002a.587.587 0 00.27-.074l.011-.004 2.554-1.483a.596.596 0 00.297-.516V2.253a.595.595 0 00-.297-.516L12.293.257a.587.587 0 00-.591 0L9.148 1.737l-.01.01a.609.609 0 00-.109.083l-.014.015a.632.632 0 00-.076.1c-.003.005-.008.01-.01.016a.57.57 0 00-.052.124l-.007.028a.612.612 0 00-.018.14v1.483c0 .572-.307 1.105-.8 1.393a1.597 1.597 0 01-1.599 0l-1.276-.742a.603.603 0 00-.13-.053l-.028-.008a.658.658 0 00-.133-.018h-.02a.57.57 0 00-.269.074c-.003.002-.008.002-.012.005L2.033 5.872a.596.596 0 00-.297.515v2.966c0 .213.113.41.297.515z" />
          <path d="M15.943 10.607a1.596 1.596 0 011.599 0l1.276.74c.041.025.085.04.13.055l.028.008c.043.01.088.016.133.018h.005c.005 0 .01-.002.014-.003a.474.474 0 00.122-.016l.021-.005a.616.616 0 00.126-.052c.004-.002.009-.002.013-.005l2.554-1.482a.597.597 0 00.297-.516V6.383a.596.596 0 00-.297-.515l-2.552-1.483a.587.587 0 00-.592 0l-2.553 1.482-.011.008a.61.61 0 00-.108.084l-.014.016a.637.637 0 00-.076.1c-.003.005-.008.01-.01.016a.57.57 0 00-.052.124l-.007.029a.612.612 0 00-.018.14v1.482c0 .572-.307 1.105-.8 1.393a1.597 1.597 0 01-1.599 0l-1.276-.742a.584.584 0 00-.13-.053l-.028-.008a.62.62 0 00-.133-.018h-.02a.587.587 0 00-.269.074l-.012.004L9.15 10a.596.596 0 00-.296.516v2.966c0 .212.112.409.296.515l2.554 1.483s.008.002.012.005c.04.022.082.04.126.052l.02.004a.57.57 0 00.123.017l.014.002h.006c.054 0 .108-.01.16-.025a.587.587 0 00.13-.054l1.277-.741a1.597 1.597 0 012.398 1.392v1.482c0 .049.007.095.019.14l.007.028a.619.619 0 00.051.125c.004.006.008.01.01.016a.6.6 0 00.076.1l.014.015c.033.032.069.06.108.084.004.002.006.006.011.008l2.554 1.483a.59.59 0 00.593 0l2.554-1.483a.597.597 0 00.296-.516v-2.965a.595.595 0 00-.296-.516l-2.554-1.483s-.008-.002-.012-.005a.54.54 0 00-.126-.051c-.007-.003-.013-.003-.02-.005a.635.635 0 00-.125-.017h-.018a.557.557 0 00-.16.026.588.588 0 00-.13.053l-1.276.742a1.595 1.595 0 01-1.598 0 1.615 1.615 0 010-2.785l-.005-.001z" />
          <path d="M14.848 18.265l-2.554-1.482-.012-.005a.526.526 0 00-.126-.052c-.007-.002-.014-.002-.02-.005a.64.64 0 00-.124-.017h-.02a.56.56 0 00-.16.026.588.588 0 00-.13.053l-1.276.742a1.594 1.594 0 01-1.598 0c-.493-.286-.8-.82-.8-1.393V14.65a.563.563 0 00-.018-.14l-.008-.028a.604.604 0 00-.051-.124l-.01-.017a.603.603 0 00-.076-.1l-.014-.015a.596.596 0 00-.109-.084c-.003-.002-.005-.006-.01-.008L5.178 12.65a.587.587 0 00-.591 0l-2.554 1.483a.596.596 0 00-.297.516v2.965c0 .213.113.41.297.516l2.554 1.483.012.004a.618.618 0 00.267.074l.016.002h.007a.55.55 0 00.16-.026.584.584 0 00.129-.053l1.277-.742a1.597 1.597 0 012.398 1.393v1.482c0 .05.007.095.019.14l.007.028c.013.044.03.085.051.125l.01.016c.022.036.047.07.076.1l.014.015c.032.032.069.06.109.084l.01.008 2.554 1.483a.587.587 0 00.593 0l2.554-1.483a.596.596 0 00.296-.515v-2.966a.596.596 0 00-.296-.516h-.002z" />
        </svg>
      </span>
    );
  }

  if (engine === 'grok') {
    return (
      <span className={`mark grok ${className}`} title={label}>
        <svg {...common} fill="currentColor" fillRule="evenodd">
          <path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815" />
        </svg>
      </span>
    );
  }

  if (engine === 'cursor') {
    return (
      <span className={`mark cursor ${className}`} title={label}>
        <svg {...common} fill="currentColor" fillRule="evenodd">
          <path d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z" />
        </svg>
      </span>
    );
  }

  if (engine === 'vibe') {
    return (
      <span className={`mark vibe ${className}`} title={label}>
        <svg {...common} viewBox="-1.5 -4.5 24 24">
          <path fill="#ffaf01" d="M3 0h3v3H3zM15 0h3v3h-3z" />
          <path fill="#ff8204" d="M3 3h6v3H3zM12 3h6v3h-6z" />
          <path fill="#fa500f" d="M3 6h15v3H3z" />
          <path fill="#e61300" d="M3 9h3v3H3zM9 9h3v3H9zM15 9h3v3h-3z" />
          <path fill="#c4001d" d="M0 12h9v3H0zM12 12h9v3h-9z" />
        </svg>
      </span>
    );
  }

  if (engine === 'pi') {
    return (
      <span className={`mark pi ${className}`} title={label}>
        <svg {...common} viewBox="-50 -50 660 660" fill="currentColor">
          <path d="M420 280H280V140H0V0H420V280Z" />
          <path d="M560 560H420V280H560V560Z" />
          <path d="M140 560H0V140H140V280H280V420H140V560Z" />
        </svg>
      </span>
    );
  }

  if (engine === 'omp') {
    return (
      <span className={`mark omp ${className}`} title={label}>
        <svg {...common} viewBox="10 14 44 44">
          <defs>
            <linearGradient id={gradient} x1="14" y1="16" x2="50" y2="56" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#ed4abf" />
              <stop offset=".5" stopColor="#9b4dff" />
              <stop offset="1" stopColor="#5ad8e6" />
            </linearGradient>
          </defs>
          <path fill={`url(#${gradient})`} d="M14 16h36v8H40v32h-8V24h-6v22h-8V24h-4z" />
        </svg>
      </span>
    );
  }

  if (engine === 'gemini') {
    return (
      <span className={`mark gemini ${className}`} title={label}>
        <svg {...common} fillRule="evenodd">
          <defs>
            <linearGradient id={gradient} x1="2" y1="22" x2="22" y2="2" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#4285f4" />
              <stop offset=".55" stopColor="#9b72cb" />
              <stop offset="1" stopColor="#d96570" />
            </linearGradient>
          </defs>
          <path fill={`url(#${gradient})`} d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" />
        </svg>
      </span>
    );
  }

  if (engine === 'kimi') {
    return (
      <span className={`mark kimi ${className}`} title={label}>
        <svg {...common} fill="currentColor" fillRule="evenodd">
          <path d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z" />
          <path d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z" />
        </svg>
      </span>
    );
  }

  if (engine === 'muse') {
    return (
      <span className={`mark muse ${className}`} title={label}>
        <svg {...common} viewBox="0 -25.24 150.48 150.48" fill="currentColor" fillRule="evenodd">
          <path d="M107.9999847,0.0000013c-12.3391113,0-21.984787,9.2935991-30.7164001,21.0993118 C65.2847366,5.821527,55.2499847,0,43.2413788,0C18.7586193,0,0,31.8620682,0,65.5862122 C0,86.6896515,10.2095623,100,27.3103466,100c12.3080502,0,21.1600361-5.8025894,36.8965454-33.3103409 c0,0,6.5597382-11.5841255,11.0725021-19.563858c1.5813522,2.5531845,3.2431107,5.3001404,4.9964676,8.2535095 l7.379303,12.4137955C102.0298843,91.8478851,110.039032,100,124.5517273,100 c16.6595764,0,25.9310303-13.4923325,25.9310303-35.0344849 C150.4827576,29.6551723,131.301178,0.0000013,107.9999847,0.0000013z M52.2068977,59.2413788 c-12.7586212,20-17.1724167,24.4827576-24.2758656,24.4827576c-7.3103428,0-11.6551704-6.4178314-11.6551704-17.8620682 c0-24.4827576,12.2068977-49.5172424,26.7586231-49.5172424c7.880127,0,14.4653816,4.5510426,24.5522308,18.9913158 C58.0087967,50.0272293,52.2068977,59.2413788,52.2068977,59.2413788z M100.3597336,56.7235756L91.5367355,42.00877 c-2.3876724-3.8832092-4.6757278-7.451458-6.8838348-10.7230263 c7.951973-12.273531,14.5113449-18.3891907,22.3126144-18.3891907c16.2069016,0,29.1724243,23.8620682,29.1724243,53.1724091 c0,11.1724167-3.6593475,17.6551743-11.2413864,17.6551743 C117.6294937,83.7241364,114.1578674,78.924736,100.3597336,56.7235756z" />
        </svg>
      </span>
    );
  }

  if (engine === 'agy' || engine === 'antigravity') {
    return (
      <span className={`mark agy ${className}`} title={label}>
        <svg {...common} viewBox="20.7 21 138 138">
          <defs>
            <linearGradient id={gradient} x1="62" y1="150" x2="128" y2="34" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#3186ff" />
              <stop offset=".5" stopColor="#3186ff" />
              <stop offset=".72" stopColor="#00b95c" />
              <stop offset=".86" stopColor="#fbbc04" />
              <stop offset="1" stopColor="#fc413d" />
            </linearGradient>
          </defs>
          <path fill={`url(#${gradient})`} d="M144.248 149.062c7.5 5.626 18.75 1.876 8.437-8.437-30.937-30-24.375-112.5-62.812-112.5-38.438 0-31.875 82.5-62.813 112.5-11.25 11.25.938 14.063 8.438 8.437 29.062-19.687 27.187-54.375 54.375-54.375 27.187 0 25.312 34.688 54.375 54.375Z" />
        </svg>
      </span>
    );
  }

  if (engine === 'shell') {
    return <span className={`mark shell ${className}`} title="Terminal">❯</span>;
  }

  const maker = engine && Object.hasOwn(MAKER_MARKS, engine) ? MAKER_MARKS[engine] : null;
  if (maker) {
    return (
      <span className={`mark maker ${className}`} title={maker.label} style={{ '--maker': maker.color } as React.CSSProperties}>
        <svg {...common} fill="currentColor" fillRule="evenodd">
          <path d={maker.path} />
        </svg>
      </span>
    );
  }

  // Engines without a drawn mark get their initial - recognisable without
  // pretending to be the vendor's logo.
  return <span className={`mark other ${className}`} title={label}>{label === 'agent' ? '·' : label.charAt(0).toLowerCase()}</span>;
});
