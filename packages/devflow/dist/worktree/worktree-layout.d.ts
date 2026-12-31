/** 解析出的仓库布局：主仓库根、git 公共目录、工作树父目录 */
export interface Layout {
    mainRoot: string;
    commonDir: string;
    worktreesDir: string;
}
export declare function resolveRepoLayout(cwd: string, dir: string | null): Layout;
