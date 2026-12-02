export type WorldCharacterState = {
  id: string;
  name: string;
  role: string;
  location: string;
  outfit: string;
  outfitPrompt?: string;
  relation: string;
  affection: string;
  mood: string;
  note: string;
  portraitUrl?: string;
};

export type WorldGoalItem = {
  id: string;
  text: string;
  done: boolean;
};

export type ChatWorldState = {
  revision: number;
  time: string;
  location: string;
  summary: string;
  goals: WorldGoalItem[];
  characters: WorldCharacterState[];
  injectInPrompt: boolean;
  updatedAt: string;
};

export function emptyChatWorldState(): ChatWorldState {
  return {
    revision: 0,
    time: '',
    location: '',
    summary: '',
    goals: [],
    characters: [],
    injectInPrompt: true,
    updatedAt: '',
  };
}
