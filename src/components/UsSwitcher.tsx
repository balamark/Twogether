import React from 'react';
import { Heart, CalendarHeart, StickyNote } from 'lucide-react';
import { tr } from '../i18n/tr';
import SectionSwitcher, { type SectionDestination } from './SectionSwitcher';

// The 我們 family switcher — same pattern as 對話's TalkSwitcher. 記錄時光 and
// 我們的牆 used to be two cards at the bottom of the 我們 page; they now live in
// this dropdown, which also opens whenever the 我們 tab is tapped, so both are
// one tap away from anywhere.
//
// The test ids of the two entries keep the old cards' names (us-calendar-entry,
// us-wall-card) so deep links in tests and docs keep working.

const DESTINATIONS: SectionDestination[] = [
  { key: 'us', label: tr('總覽', 'Overview'), hint: tr('感情存款、我們正在愛與一起成長', 'Love bank, loving and growing together'), testId: 'us-overview-entry', Icon: Heart },
  { key: 'calendar', label: tr('記錄時光', 'Calendar'), hint: tr('親密與心情的月曆，看見你們的節奏', 'A calendar of intimacy and moods, to see your rhythm'), testId: 'us-calendar-entry', Icon: CalendarHeart },
  { key: 'wall', label: tr('我們的牆', 'Our wall'), hint: tr('一起貼上照片和想說的話，留住彼此的日常', 'Pin photos and notes together to keep your everyday moments'), testId: 'us-wall-card', Icon: StickyNote },
];

interface UsSwitcherProps {
  current: string;
  onNavigate: (view: string) => void;
  openRequest?: boolean;
  onOpenRequestConsumed?: () => void;
}

const UsSwitcher: React.FC<UsSwitcherProps> = (props) => (
  <SectionSwitcher section={tr('我們', 'Us')} destinations={DESTINATIONS} testIdPrefix="us-switcher" {...props} />
);

export default UsSwitcher;
