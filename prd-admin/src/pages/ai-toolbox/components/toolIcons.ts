import {
  FileText,
  Palette,
  PenTool,
  Bug,
  Code2,
  Languages,
  FileSearch,
  BarChart3,
  Bot,
  Lightbulb,
  Target,
  Wrench,
  Sparkles,
  Rocket,
  MessageSquare,
  Zap,
  Brain,
  Cpu,
  Database,
  Globe,
  Image,
  Music,
  Video,
  BookOpen,
  GraduationCap,
  Briefcase,
  Heart,
  Star,
  Shield,
  Lock,
  Search,
  Layers,
  Swords,
  FolderKanban,
  Mail,
  AudioLines,
  Blocks,
  Clapperboard,
  ClipboardCheck,
  Factory,
  FileBarChart,
  GitPullRequest,
  Link2,
  ListTree,
  Mic,
  Route,
  Share2,
  Terminal,
  Workflow,
  ScanSearch,
  Wand2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { PaSecretary } from '@/lib/paSecretaryIconRegistry';

const ICON_MAP: Record<string, LucideIcon> = {
  FileText, Palette, PenTool, Bug, Code2, Languages, FileSearch, BarChart3,
  Bot, Lightbulb, Target, Wrench, Sparkles, Rocket, MessageSquare, Zap,
  Brain, Cpu, Database, Globe, Image, Music, Video, BookOpen,
  GraduationCap, Briefcase, Heart, Star, Shield, Lock, Search, Layers, Swords,
  FolderKanban, Mail,
  // 内置工具图标（toolboxStore BUILTIN_TOOLS 用到,与首页启动器覆盖面对齐;
  // 瓦片化后图标是主视觉,缺失会整排回退成 Bot —— Codex P2）
  AudioLines, Blocks, Clapperboard, ClipboardCheck, Factory, FileBarChart,
  GitPullRequest, Link2, ListTree, Mic, Route, Share2, Terminal, Workflow, ScanSearch, Wand2,
  PaSecretary,
};

/** 工具图标名来自后端和内置清单；认不出的统一用机器人。 */
export function getToolIcon(iconName: string): LucideIcon {
  return ICON_MAP[iconName] || Bot;
}
