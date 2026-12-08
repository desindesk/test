export type ThemePreference = 'light' | 'dark' | 'system';

export const DESIGN_BREAKPOINTS = {
  mobileMaxPx: 640,
  tabletMaxPx: 1024,
} as const;

export const HOME_DESTINATIONS = [
  { id: 'my-work', label: 'My Work' },
  { id: 'projects', label: 'Projects' },
  { id: 'library', label: 'Library' },
  { id: 'people', label: 'People' },
  { id: 'contacts', label: 'Contacts' },
] as const;

export const ADMIN_HOME_DESTINATION = {
  id: 'organisation-settings',
  label: 'Organisation Settings',
} as const;

export const PERSISTENT_TOP_NAV_ITEMS = [
  { id: 'home', label: 'Home' },
  { id: 'my-work', label: 'My Work' },
  { id: 'projects', label: 'Projects' },
  { id: 'library', label: 'Library' },
] as const;

export const MY_WORK_SIDEBAR_ITEMS = [
  { id: 'my-projects', label: 'My Projects' },
  { id: 'boards', label: 'Boards' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'schedule', label: 'Schedule' },
  { id: 'meetings', label: 'Meetings' },
  { id: 'pinned', label: 'Pinned' },
] as const;

export const PROJECT_WORKING_DESTINATIONS = [
  { id: 'work-space', label: 'Work Space' },
  { id: 'overview', label: 'Overview' },
  { id: 'project-tasks', label: 'Project Tasks' },
  { id: 'project-schedule', label: 'Project Schedule' },
  { id: 'project-meetings', label: 'Project Meetings' },
  { id: 'project-library', label: 'Project Library' },
  { id: 'more', label: 'More' },
] as const;
