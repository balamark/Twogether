import React from 'react';
import { MessageCircleHeart, Drama, HeartHandshake } from 'lucide-react';
import { tr } from '../i18n/tr';
import SectionSwitcher, { type SectionDestination } from './SectionSwitcher';

// The 對話 family switcher. 對話 (bottom tab bar) lands straight on 說開一件事;
// this sticky title row names where you are and folds the sibling destinations
// into one dropdown, so the 對話 section adds a single line of chrome instead of
// a second row of capsule chips stacked on top of each view's own tabs.
//
// Tapping the 對話 tab again while already in the section opens the same menu
// (App sets `openRequest`), so the bottom bar stays the one-thumb way in.

const DESTINATIONS: SectionDestination[] = [
  { key: 'events', label: tr('說開一件事', 'Talk it through'), hint: tr('把卡住的事好好說開', 'Work through what\'s stuck, together'), testId: 'talk-events-entry', Icon: MessageCircleHeart },
  { key: 'roleplay', label: tr('角色扮演', 'Role play'), hint: tr('劇本、創作市集與情趣遊戲', 'Scripts, creator marketplace and games'), testId: 'talk-roleplay-entry', Icon: Drama },
  { key: 'therapists', label: tr('專業諮商師', 'Counselors'), hint: tr('找真人諮商師陪你們談', 'Talk it over with a real counselor'), testId: 'talk-therapists-entry', Icon: HeartHandshake },
];

interface TalkSwitcherProps {
  current: string;
  onNavigate: (view: string) => void;
  openRequest?: boolean;
  onOpenRequestConsumed?: () => void;
}

const TalkSwitcher: React.FC<TalkSwitcherProps> = (props) => (
  <SectionSwitcher section={tr('對話', 'Talk')} destinations={DESTINATIONS} testIdPrefix="talk-switcher" {...props} />
);

export default TalkSwitcher;
